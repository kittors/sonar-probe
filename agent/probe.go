package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/binary"
	"errors"
	"math"
	"net"
	"os"
	"strconv"
	"sync"
	"syscall"
	"time"
)

/*
线路探测：从这台机器出发，测到指定地址的延迟和丢包。

面板只告诉我们测哪个地址、多久一次。发几个包、等多久、最多测几个目标、最快多快，
全部写死在这里 —— 面板一旦被攻破，这条通道最多让机器每隔十秒往某个地址
发五个小包，既成不了打别人的工具，也跑不了任何命令。
*/

const (
	// 每轮五个包：丢一个就是 20%，再少看不出丢包，再多就是在给对方添负担
	probePackets = 5
	probeGap     = 200 * time.Millisecond
	/*
	 * 一秒没回来就算丢。
	 *
	 * TCP 这边不能放宽：SYN 丢了之后内核正好在一秒时重发，等过了这个点再连上，
	 * 量到的就是"一秒多的延迟"而不是"丢了一个包"，丢包率永远是零。
	 */
	probeTimeout = time.Second
	probeResolve = 3 * time.Second

	maxProbeTasks    = 50
	minProbeInterval = 10   // 秒
	maxProbeInterval = 3600 // 秒
	maxProbeParallel = 8

	// 和面板断开时把结果攒着。最想看的恰恰是断开的那几分钟，但也不能无限攒
	maxProbeQueue  = 1000
	maxProbeAge    = time.Hour
	maxProbeReport = 200

	// 用 -probes=false 关掉时报给面板的版本号，界面上据此说明"这台机器关掉了探测"
	probeRevOff = "off"
)

// ProbeTask 是面板下发的一个探测目标。
type ProbeTask struct {
	ID              string `json:"id"`
	Kind            string `json:"kind"` // tcp | icmp
	Host            string `json:"host"`
	Port            int    `json:"port"`
	IntervalSeconds int    `json:"intervalSeconds"`
}

// ProbePlan 是这台机器该测的全部目标。Rev 是面板算的指纹，原样带回去，
// 面板靠它判断我们手上的是不是最新的一份。
type ProbePlan struct {
	Rev   string      `json:"rev"`
	Tasks []ProbeTask `json:"tasks"`
}

// ProbeResult 是一轮探测的结果。
type ProbeResult struct {
	ID string `json:"id"`
	// 多久以前测的，上报那一刻才算。不报绝对时刻：两边的时钟可能差出几个小时
	AgeMs int64 `json:"ageMs"`
	// Sent 为 0 表示这一轮没测成（比如没有权限），面板不把它算成丢包
	Sent   int     `json:"sent"`
	Lost   int     `json:"lost"`
	RTTAvg float64 `json:"rttAvg"`
	RTTMax float64 `json:"rttMax"`
	// 一个都没回来时的原因：dns | refused | unreachable | timeout | permission | failed
	Error string `json:"error,omitempty"`

	at  time.Time
	seq uint64
}

type probeJob struct {
	task    ProbeTask
	next    time.Time
	running bool
}

// Prober 按计划测，把结果攒着等上报。
type Prober struct {
	off     bool
	measure func(context.Context, ProbeTask) ProbeResult

	mu    sync.Mutex
	rev   string
	jobs  map[string]*probeJob
	queue []ProbeResult
	seq   uint64
	slots chan struct{}
}

func newProber(enabled bool) *Prober {
	return &Prober{
		off:     !enabled,
		measure: measureProbe,
		jobs:    map[string]*probeJob{},
		slots:   make(chan struct{}, maxProbeParallel),
	}
}

// Rev 是手上这份计划的版本，跟着每次上报带给面板。
func (p *Prober) Rev() string {
	if p.off {
		return probeRevOff
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.rev
}

func validTask(t ProbeTask) bool {
	if t.ID == "" || t.Host == "" || len(t.Host) > 253 {
		return false
	}
	switch t.Kind {
	case "tcp":
		return t.Port > 0 && t.Port < 65536
	case "icmp":
		return true
	}
	// 以后新增的类型，这个版本不认得，跳过就好
	return false
}

// SetPlan 换上新的一份计划。没变的目标保持原来的节奏，不会因为加了一个新目标就全部重来。
func (p *Prober) SetPlan(plan ProbePlan) {
	p.setPlanAt(plan, time.Now())
}

func (p *Prober) setPlanAt(plan ProbePlan, now time.Time) {
	if p.off {
		return
	}
	p.mu.Lock()
	defer p.mu.Unlock()

	next := make(map[string]*probeJob, len(plan.Tasks))
	fresh := 0
	for _, t := range plan.Tasks {
		if len(next) >= maxProbeTasks {
			break
		}
		if !validTask(t) {
			continue
		}
		if old, ok := p.jobs[t.ID]; ok && old.task == t {
			next[t.ID] = old
			continue
		}
		// 新目标错开半秒依次开始，免得以后每一轮都挤在同一瞬间发包，自己把自己挤丢
		next[t.ID] = &probeJob{task: t, next: now.Add(time.Duration(fresh) * 500 * time.Millisecond)}
		fresh++
	}
	p.jobs = next
	p.rev = plan.Rev
}

// Reset 丢掉计划和攒着的结果。机器被面板删除之后，不该继续替它测。
func (p *Prober) Reset() {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.jobs = map[string]*probeJob{}
	p.queue = nil
	p.rev = ""
}

func probeInterval(t ProbeTask) time.Duration {
	// 先收敛再换算：一个天文数字乘成纳秒会溢出成负数，反倒变成最快的那一档
	return time.Duration(min(max(t.IntervalSeconds, minProbeInterval), maxProbeInterval)) * time.Second
}

// Run 一直跑到 ctx 结束。
func (p *Prober) Run(ctx context.Context) {
	if p.off {
		return
	}
	tick := time.NewTicker(250 * time.Millisecond)
	defer tick.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case now := <-tick.C:
			p.launchDue(ctx, now)
		}
	}
}

func (p *Prober) launchDue(ctx context.Context, now time.Time) {
	p.mu.Lock()
	defer p.mu.Unlock()
	for _, job := range p.jobs {
		if job.running || now.Before(job.next) {
			continue
		}
		job.running = true
		// 按原来的节拍往下排，而不是从现在起算，不然每轮都会晚一点点，越拖越偏
		interval := probeInterval(job.task)
		job.next = job.next.Add(interval)
		if !job.next.After(now) {
			job.next = now.Add(interval)
		}
		go p.runJob(ctx, job)
	}
}

func (p *Prober) runJob(ctx context.Context, job *probeJob) {
	select {
	case p.slots <- struct{}{}:
	case <-ctx.Done():
		return
	}
	defer func() { <-p.slots }()

	at := time.Now()
	res := p.measure(ctx, job.task)
	res.ID = job.task.ID
	res.at = at

	p.mu.Lock()
	defer p.mu.Unlock()
	job.running = false
	// 正在退出，没发完的包不是丢包；测的途中目标被删了或者改了地址，这个结果也不作数
	if ctx.Err() != nil || p.jobs[job.task.ID] != job {
		return
	}
	p.seq++
	res.seq = p.seq
	p.queue = append(p.queue, res)
	if over := len(p.queue) - maxProbeQueue; over > 0 {
		p.queue = append([]ProbeResult(nil), p.queue[over:]...)
	}
}

// Pending 取出这次该上报的结果，从最早的开始。上报成功之后要调 Commit。
func (p *Prober) Pending() []ProbeResult {
	p.mu.Lock()
	defer p.mu.Unlock()
	now := time.Now()
	// 太久以前的面板也不收
	keep := p.queue[:0]
	for _, r := range p.queue {
		if now.Sub(r.at) < maxProbeAge {
			keep = append(keep, r)
		}
	}
	p.queue = keep

	out := append([]ProbeResult(nil), p.queue[:min(len(p.queue), maxProbeReport)]...)
	for i := range out {
		out[i].AgeMs = now.Sub(out[i].at).Milliseconds()
	}
	return out
}

// Commit 确认这一批已经送到。按编号删而不是按个数：上报的那几秒里又会有新结果进来。
func (p *Prober) Commit(sent []ProbeResult) {
	if len(sent) == 0 {
		return
	}
	last := sent[len(sent)-1].seq
	p.mu.Lock()
	defer p.mu.Unlock()
	i := 0
	for i < len(p.queue) && p.queue[i].seq <= last {
		i++
	}
	p.queue = append([]ProbeResult(nil), p.queue[i:]...)
}

// —————————————————————————————————————————————————————————
// 真正去测
// —————————————————————————————————————————————————————————

func measureProbe(ctx context.Context, t ProbeTask) ProbeResult {
	addr, err := resolveProbe(ctx, t.Host)
	if err != nil {
		return ProbeResult{Sent: probePackets, Lost: probePackets, Error: "dns"}
	}
	if t.Kind == "tcp" {
		return probeTCP(ctx, net.JoinHostPort(addr.String(), strconv.Itoa(t.Port)))
	}
	return probeICMP(ctx, addr)
}

// resolveProbe 先把域名解析好。放进每个包里去做的话，量到的延迟就带上了 DNS 的耗时。
func resolveProbe(ctx context.Context, host string) (*net.IPAddr, error) {
	ctx, cancel := context.WithTimeout(ctx, probeResolve)
	defer cancel()
	addrs, err := net.DefaultResolver.LookupIPAddr(ctx, host)
	if err != nil {
		return nil, err
	}
	// 有 IPv4 就用 IPv4：不少机器只有 IPv4，而域名两种记录都有，挑了 IPv6 就全军覆没
	for i := range addrs {
		if addrs[i].IP.To4() != nil {
			return &addrs[i], nil
		}
	}
	if len(addrs) == 0 {
		return nil, errors.New("no address")
	}
	return &addrs[0], nil
}

// sendRound 依次发 probePackets 个包，汇总成一轮的结果。
func sendRound(ctx context.Context, once func(seq int) (time.Duration, error)) ProbeResult {
	var res ProbeResult
	var sum, slowest time.Duration
	var lastErr error
	for i := 0; i < probePackets; i++ {
		if i > 0 {
			select {
			case <-ctx.Done():
				return res
			case <-time.After(probeGap):
			}
		}
		res.Sent++
		rtt, err := once(i)
		if err != nil {
			res.Lost++
			lastErr = err
			continue
		}
		sum += rtt
		slowest = max(slowest, rtt)
	}
	if got := res.Sent - res.Lost; got > 0 {
		res.RTTAvg = millis(sum / time.Duration(got))
		res.RTTMax = millis(slowest)
	} else {
		res.Error = probeErrorCode(lastErr)
	}
	return res
}

func millis(d time.Duration) float64 {
	return math.Round(float64(d)/float64(time.Millisecond)*100) / 100
}

func probeErrorCode(err error) string {
	var ne net.Error
	switch {
	case errors.Is(err, syscall.ECONNREFUSED):
		return "refused"
	case errors.Is(err, syscall.EHOSTUNREACH), errors.Is(err, syscall.ENETUNREACH), errors.Is(err, syscall.EADDRNOTAVAIL):
		return "unreachable"
	case errors.As(err, &ne) && ne.Timeout():
		return "timeout"
	}
	return "failed"
}

// probeTCP 量的是三次握手的时间，连上就断，不发任何数据。
func probeTCP(ctx context.Context, address string) ProbeResult {
	d := net.Dialer{Timeout: probeTimeout}
	return sendRound(ctx, func(int) (time.Duration, error) {
		start := time.Now()
		conn, err := d.DialContext(ctx, "tcp", address)
		if err != nil {
			return 0, err
		}
		rtt := time.Since(start)
		_ = conn.Close()
		return rtt, nil
	})
}

// probeICMP 就是 ping。
//
// 自己拼报文，不调系统的 ping：精简系统里不一定装了它，不同发行版的输出格式也不一样，
// 而且"把面板给的地址拼进命令行"正是我们说好了绝不做的事。
func probeICMP(ctx context.Context, addr *net.IPAddr) ProbeResult {
	v6 := addr.IP.To4() == nil
	conn, dst, err := openICMP(addr, v6)
	if err != nil {
		if errors.Is(err, os.ErrPermission) {
			return ProbeResult{Error: "permission"}
		}
		return ProbeResult{Sent: probePackets, Lost: probePackets, Error: probeErrorCode(err)}
	}
	defer conn.Close()

	// 原始套接字收得到本机所有的 ICMP 回包，得认出哪些是自己的。
	// 内核可能改写报文里的编号，所以认的是正文里这串随机数
	token := make([]byte, 8)
	_, _ = rand.Read(token)

	return sendRound(ctx, func(seq int) (time.Duration, error) {
		start := time.Now()
		if _, err := conn.WriteTo(echoRequest(v6, uint16(seq), token), dst); err != nil {
			return 0, err
		}
		if err := conn.SetReadDeadline(start.Add(probeTimeout)); err != nil {
			return 0, err
		}
		buf := make([]byte, 1500)
		for {
			n, _, err := conn.ReadFrom(buf)
			if err != nil {
				return 0, err
			}
			// 上一个包迟到的回信序号对不上，不会被错认成这一个的
			if isEchoReply(buf[:n], v6, uint16(seq), token) {
				return time.Since(start), nil
			}
		}
	})
}

const icmpHeader = 8

func echoRequest(v6 bool, seq uint16, token []byte) []byte {
	// 正文 56 字节，和 ping 的默认大小一样
	msg := make([]byte, icmpHeader+56)
	msg[0] = 8
	if v6 {
		msg[0] = 128
	}
	binary.BigEndian.PutUint16(msg[4:], uint16(os.Getpid()))
	binary.BigEndian.PutUint16(msg[6:], seq)
	copy(msg[icmpHeader:], token)
	// ICMPv6 的校验和要带上源地址，由内核来填
	if !v6 {
		binary.BigEndian.PutUint16(msg[2:], icmpChecksum(msg))
	}
	return msg
}

func isEchoReply(b []byte, v6 bool, seq uint16, token []byte) bool {
	want := byte(0)
	if v6 {
		want = 129
	} else if len(b) > 20 && b[0]>>4 == 4 {
		// macOS 的无特权 ICMP 套接字连 IP 头一起给。回显应答的第一个字节是 0，不会认错
		b = b[int(b[0]&0x0f)*4:]
	}
	return len(b) >= icmpHeader+len(token) &&
		b[0] == want && b[1] == 0 &&
		binary.BigEndian.Uint16(b[6:]) == seq &&
		bytes.Equal(b[icmpHeader:icmpHeader+len(token)], token)
}

func icmpChecksum(b []byte) uint16 {
	var sum uint32
	for i := 0; i+1 < len(b); i += 2 {
		sum += uint32(binary.BigEndian.Uint16(b[i:]))
	}
	if len(b)%2 == 1 {
		sum += uint32(b[len(b)-1]) << 8
	}
	for sum>>16 != 0 {
		sum = sum>>16 + sum&0xffff
	}
	return ^uint16(sum)
}

// openICMP 先试原始套接字（要 root），不行再试无特权的那种（要系统放行 ping_group_range）。
func openICMP(addr *net.IPAddr, v6 bool) (net.PacketConn, net.Addr, error) {
	network, local := "ip4:icmp", "0.0.0.0"
	if v6 {
		network, local = "ip6:ipv6-icmp", "::"
	}
	conn, err := net.ListenPacket(network, local)
	if err == nil {
		return conn, addr, nil
	}
	if !errors.Is(err, os.ErrPermission) {
		return nil, nil, err
	}
	if conn, derr := listenPing(v6); derr == nil {
		return conn, &net.UDPAddr{IP: addr.IP, Zone: addr.Zone}, nil
	}
	return nil, nil, err
}
