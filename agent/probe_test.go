package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"testing"
	"time"
)

func task(id string) ProbeTask {
	return ProbeTask{ID: id, Kind: "tcp", Host: "192.0.2.1", Port: 443, IntervalSeconds: 60}
}

// instant 是一个不碰网络的测法。
func instant(context.Context, ProbeTask) ProbeResult {
	return ProbeResult{Sent: 5, RTTAvg: 1, RTTMax: 2}
}

// drain 等所有在跑的都结束。
func drain(t *testing.T, p *Prober) {
	t.Helper()
	for i := 0; i < 400; i++ {
		p.mu.Lock()
		busy := false
		for _, j := range p.jobs {
			busy = busy || j.running
		}
		p.mu.Unlock()
		if !busy {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatal("探测一直没结束")
}

// —— 测法

func TestProbeTCP(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	port := ln.Addr().(*net.TCPAddr).Port
	probe := ProbeTask{Kind: "tcp", Host: "127.0.0.1", Port: port}

	res := measureProbe(context.Background(), probe)
	if res.Sent != probePackets || res.Lost != 0 || res.Error != "" {
		t.Fatalf("本机端口应当全通：%+v", res)
	}
	if res.RTTAvg <= 0 || res.RTTMax < res.RTTAvg {
		t.Fatalf("延迟不对：%+v", res)
	}

	_ = ln.Close()
	res = measureProbe(context.Background(), probe)
	if res.Lost != probePackets || res.Error != "refused" || res.RTTAvg != 0 {
		t.Fatalf("端口关了应当是 refused：%+v", res)
	}
}

func TestProbeDNSFailureCountsAsLoss(t *testing.T) {
	res := measureProbe(context.Background(), ProbeTask{Kind: "tcp", Host: "bad..name", Port: 1})
	if res.Sent != probePackets || res.Lost != probePackets || res.Error != "dns" {
		t.Fatalf("%+v", res)
	}
}

func TestProbeICMPLoopback(t *testing.T) {
	for _, host := range []string{"127.0.0.1", "::1"} {
		res := measureProbe(context.Background(), ProbeTask{Kind: "icmp", Host: host})
		if res.Error == "permission" {
			if res.Sent != 0 || res.Lost != 0 {
				t.Fatalf("没有权限不能算丢包：%+v", res)
			}
			t.Skip("当前用户不能发 ICMP")
		}
		if res.Error == "unreachable" && host == "::1" {
			t.Skip("这台机器没有 IPv6")
		}
		if res.Lost != 0 || res.RTTAvg <= 0 {
			t.Fatalf("%s 应当全通：%+v", host, res)
		}
	}
}

// 部分丢包时，平均值只按收到的算，也不带失败原因。
func TestSendRoundPartialLoss(t *testing.T) {
	res := sendRound(context.Background(), func(seq int) (time.Duration, error) {
		if seq%2 == 1 {
			return 0, os.ErrDeadlineExceeded
		}
		return time.Duration(seq+1) * 10 * time.Millisecond, nil
	})
	if res.Sent != 5 || res.Lost != 2 || res.RTTAvg != 30 || res.RTTMax != 50 || res.Error != "" {
		t.Fatalf("%+v", res)
	}
	res = sendRound(context.Background(), func(int) (time.Duration, error) { return 0, os.ErrDeadlineExceeded })
	if res.Lost != 5 || res.Error != "timeout" {
		t.Fatalf("%+v", res)
	}
}

func TestEchoMatching(t *testing.T) {
	token := []byte("01234567")
	reply := func(typ byte, seq uint16, tok []byte) []byte {
		b := echoRequest(false, seq, tok)
		b[0] = typ
		return b
	}
	withIPHeader := append(append([]byte{0x45}, make([]byte, 19)...), reply(0, 3, token)...)
	cases := []struct {
		name string
		b    []byte
		v6   bool
		want bool
	}{
		{"正常回信", reply(0, 3, token), false, true},
		{"带着 IP 头", withIPHeader, false, true},
		{"IPv6 回信", reply(129, 3, token), true, true},
		{"自己发出去的那个", reply(8, 3, token), false, false},
		{"上一个包迟到的回信", reply(0, 2, token), false, false},
		{"别的进程在 ping", reply(0, 3, []byte("76543210")), false, false},
		{"截断的报文", reply(0, 3, token)[:10], false, false},
		{"空的", nil, false, false},
		{"只剩 IP 头", withIPHeader[:21], false, false},
	}
	for _, c := range cases {
		if got := isEchoReply(c.b, c.v6, 3, token); got != c.want {
			t.Errorf("%s：%v，应为 %v", c.name, got, c.want)
		}
	}
	// 带着校验和再算一遍应当得零
	if sum := icmpChecksum(echoRequest(false, 7, token)); sum != 0 {
		t.Errorf("校验和不对：%#x", sum)
	}
}

// —— 计划

func TestPlanIsLimitedLocally(t *testing.T) {
	p := newProber(true)
	bad := []ProbeTask{
		{ID: "", Kind: "tcp", Host: "h", Port: 1},
		{ID: "a", Kind: "tcp", Host: "", Port: 1},
		{ID: "b", Kind: "tcp", Host: "h", Port: 0},
		{ID: "c", Kind: "tcp", Host: "h", Port: 70000},
		{ID: "d", Kind: "exec", Host: "h", Port: 1},
		{ID: "e", Kind: "icmp", Host: strings.Repeat("h", 300)},
	}
	p.SetPlan(ProbePlan{Rev: "r1", Tasks: bad})
	if len(p.jobs) != 0 || p.Rev() != "r1" {
		t.Fatalf("不合法的目标不该收下，但版本要记住，否则面板会一直重发：%d %q", len(p.jobs), p.Rev())
	}

	many := make([]ProbeTask, 500)
	for i := range many {
		many[i] = task(fmt.Sprint(i))
	}
	p.SetPlan(ProbePlan{Rev: "r2", Tasks: many})
	if len(p.jobs) != maxProbeTasks {
		t.Fatalf("收下了 %d 个", len(p.jobs))
	}

	for sec, want := range map[int]time.Duration{0: 10 * time.Second, -5: 10 * time.Second, 60: time.Minute, 1 << 40: time.Hour} {
		if got := probeInterval(ProbeTask{IntervalSeconds: sec}); got != want {
			t.Errorf("间隔 %d 秒 → %s，应为 %s", sec, got, want)
		}
	}
}

func TestScheduleKeepsPace(t *testing.T) {
	p := newProber(true)
	p.measure = instant
	ctx := context.Background()
	t0 := time.Now()
	p.setPlanAt(ProbePlan{Rev: "1", Tasks: []ProbeTask{task("a"), task("b")}}, t0)

	step := func(at time.Duration) int {
		p.launchDue(ctx, t0.Add(at))
		drain(t, p)
		return len(p.Pending())
	}
	if n := step(0); n != 1 {
		t.Fatalf("新目标要错开，不能一起开始：%d", n)
	}
	if n := step(time.Second); n != 2 {
		t.Fatalf("%d", n)
	}
	// 晚了一点才轮到，下一轮仍按原来的节拍
	step(61 * time.Second)
	if n := len(p.Pending()); n != 4 {
		t.Fatalf("%d", n)
	}

	before := p.jobs["a"].next
	p.setPlanAt(ProbePlan{Rev: "2", Tasks: []ProbeTask{task("a"), task("c")}}, t0.Add(70*time.Second))
	if !p.jobs["a"].next.Equal(before) {
		t.Fatal("没变的目标被打乱了节奏")
	}
	if p.jobs["b"] != nil {
		t.Fatal("b 已经不在计划里了")
	}
	changed := task("a")
	changed.Port = 8443
	p.setPlanAt(ProbePlan{Rev: "3", Tasks: []ProbeTask{changed}}, t0.Add(80*time.Second))
	if p.jobs["a"].next.After(t0.Add(80 * time.Second)) {
		t.Fatal("改了地址应当马上重测，而不是等满一轮")
	}
}

// 测到一半目标没了、机器被删了、进程要退出了：这个结果都不能算数。
func TestStaleResultsAreDropped(t *testing.T) {
	for name, interrupt := range map[string]func(*Prober, context.CancelFunc){
		"目标删了": func(p *Prober, _ context.CancelFunc) { p.SetPlan(ProbePlan{Rev: "2"}) },
		"机器删了": func(p *Prober, _ context.CancelFunc) { p.Reset() },
		"要退出了": func(_ *Prober, stop context.CancelFunc) { stop() },
	} {
		p := newProber(true)
		started, finish := make(chan struct{}), make(chan struct{})
		p.measure = func(context.Context, ProbeTask) ProbeResult {
			close(started)
			<-finish
			return ProbeResult{Sent: 5, Lost: 5}
		}
		ctx, stop := context.WithCancel(context.Background())
		p.SetPlan(ProbePlan{Rev: "1", Tasks: []ProbeTask{task("a")}})
		job := p.jobs["a"]
		var wg sync.WaitGroup
		wg.Add(1)
		go func() { defer wg.Done(); p.runJob(ctx, job) }()
		<-started
		interrupt(p, stop)
		close(finish)
		wg.Wait()
		stop()
		if n := len(p.Pending()); n != 0 {
			t.Errorf("%s：留下了 %d 个结果", name, n)
		}
	}
}

func TestQueueIsBounded(t *testing.T) {
	p := newProber(true)
	p.measure = instant
	p.SetPlan(ProbePlan{Rev: "1", Tasks: []ProbeTask{task("a")}})
	job := p.jobs["a"]
	for i := 0; i < maxProbeQueue+50; i++ {
		p.runJob(context.Background(), job)
	}
	if len(p.queue) != maxProbeQueue || p.queue[0].seq != 51 {
		t.Fatalf("应当丢掉最早的：%d 条，第一条编号 %d", len(p.queue), p.queue[0].seq)
	}

	batch := p.Pending()
	if len(batch) != maxProbeReport {
		t.Fatalf("一次最多报 %d 条，实际 %d", maxProbeReport, len(batch))
	}
	// 上报的那几秒里又来了新结果
	p.runJob(context.Background(), job)
	p.Commit(batch)
	// 队列本来就满着，新来的那条把最早的一条挤掉了 —— 那条正好在已经送到的这批里
	if len(p.queue) != maxProbeQueue-maxProbeReport+1 {
		t.Fatalf("剩 %d 条", len(p.queue))
	}
	if p.queue[0].seq != batch[len(batch)-1].seq+1 {
		t.Fatal("删错了")
	}

	p.queue[0].at = time.Now().Add(-2 * time.Hour)
	if next := p.Pending(); next[0].seq != batch[len(batch)-1].seq+2 {
		t.Fatal("太久以前的结果应当丢掉")
	}
}

// —— 和面板的来回

type quietCollector struct{ Collector }

func (quietCollector) Sample() (Metric, error)        { return Metric{}, nil }
func (quietCollector) Services() []ServiceTraffic     { return nil }
func (quietCollector) Peers() []PeerTraffic           { return nil }
func (quietCollector) Attribution() AttributionStatus { return AttributionStatus{OK: true} }
func (quietCollector) CommitReported()                {}

func TestReportRoundTrip(t *testing.T) {
	var got []map[string]any
	fail, reply := false, `{"ok":true,"commands":[]}`
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		got = append(got, body)
		if fail {
			w.WriteHeader(http.StatusBadGateway)
			return
		}
		_, _ = w.Write([]byte(reply))
	}))
	defer srv.Close()

	p := newProber(true)
	p.measure = instant
	send := func() map[string]any {
		t.Helper()
		_, err := reportOnce(context.Background(), config{panel: srv.URL, nodeID: "a"}, quietCollector{}, p)
		if fail != (err != nil) {
			t.Fatalf("fail=%v err=%v", fail, err)
		}
		return got[len(got)-1]
	}

	reply = `{"ok":true,"commands":[],"probes":{"rev":"r1","tasks":[{"id":"t","kind":"tcp","host":"h","port":1,"intervalSeconds":60}]}}`
	first := send()
	if rev, ok := first["probeRev"]; !ok || rev != "" {
		t.Fatalf("还没领到任务也要带上空的版本号，面板靠它认出会探测的版本：%v", first["probeRev"])
	}
	if p.Rev() != "r1" || len(p.jobs) != 1 {
		t.Fatal("没有换上新计划")
	}

	reply = `{"ok":true,"commands":[]}`
	p.runJob(context.Background(), p.jobs["t"])
	fail = true
	if n := len(send()["probeResults"].([]any)); n != 1 {
		t.Fatalf("%d", n)
	}
	fail = false
	again := send()["probeResults"].([]any)
	if len(again) != 1 || again[0].(map[string]any)["id"] != "t" {
		t.Fatalf("上次没送到的要重发：%v", again)
	}
	last := send()
	if last["probeResults"] != nil {
		t.Fatal("送到了就不该再发")
	}
	if last["probeRev"] != "r1" || p.Rev() != "r1" {
		t.Fatal("面板没带任务，说明没变，不能把手上的清掉")
	}
}

func TestProbesCanBeTurnedOff(t *testing.T) {
	p := newProber(false)
	p.SetPlan(ProbePlan{Rev: "r1", Tasks: []ProbeTask{task("a")}})
	if p.Rev() != probeRevOff || len(p.jobs) != 0 {
		t.Fatalf("关掉之后不该再接任务：%q %d", p.Rev(), len(p.jobs))
	}
	done := make(chan struct{})
	go func() { p.Run(context.Background()); close(done) }()
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("关掉之后不该还在跑")
	}
}

func TestProbeErrorCode(t *testing.T) {
	if got := probeErrorCode(errors.New("boom")); got != "failed" {
		t.Fatal(got)
	}
}
