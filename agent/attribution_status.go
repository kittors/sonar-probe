package main

import (
	"errors"
	"fmt"
	"io/fs"
	"strings"
)

/*
归因可用性

流量归因依赖内核侧的几个前提，缺任何一个，结果都是"一条数据都没有" ——
和"这台机器很闲"长得一模一样。早先这里对读不到、全是零的情况一律静默跳过，
于是七台机器里六台没有归因，而面板上看到的只是一张空表，没有任何地方
说过它其实坏了，也没有说该去修什么。

所以每次上报都带上判断结果：能不能归因，不能的话卡在哪一步。
原因用固定的代码表达，说明文字和修复步骤由面板负责（apps/server/src/attribution.ts）——
改一句话不该要求所有机器重新部署采集端。新增代码时两边一起加。
*/
type AttributionStatus struct {
	OK     bool   `json:"ok"`
	Reason string `json:"reason,omitempty"`
	// 只装排查用的原始事实（系统报的错误原文），不装给人看的解释
	Detail string `json:"detail,omitempty"`
}

const (
	// 内核没加载 nf_conntrack：连 sysctl 开关都不存在
	reasonModuleMissing = "module_missing"
	// 模块在，但内核没编 /proc/net/nf_conntrack 这个接口（Ubuntu 的内核默认就没有）
	reasonNoProcfs = "no_procfs"
	// 有这个文件，读不了 —— 多半不是 root 跑的
	reasonNoPermission = "no_permission"
	reasonReadFailed   = "read_failed"
	// nf_conntrack_acct = 0：连接都在，字节数一个都没记
	reasonAcctOff = "acct_off"
	// 表是空的：没有任何 netfilter 规则引用 conntrack，内核不会主动跟踪
	reasonNotTracking = "not_tracking"
	// 开关刚打开。内核只给**新建立**的连接配计数器，老连接永远不会补上
	reasonNoCounters  = "no_counters"
	reasonUnsupported = "unsupported_os"
)

// ctProbe 是读一遍 conntrack 顺手记下的事实，判断归因可用性只看它。
type ctProbe struct {
	// net.netfilter.nf_conntrack_acct 的内容；空串表示这个开关根本不存在
	acct string
	// 打开 / 读取 /proc/net/nf_conntrack 时的错误
	err error
	// 表里的连接总数
	entries int
	// 其中带字节计数的。关着 acct 时建立的连接整行没有 bytes= 字段
	counted int
}

// diagnose 把探测到的事实翻译成"能不能归因、卡在哪"。
//
// 顺序就是排查顺序：每一条都以前面几条已经满足为前提，
// 反过来判的话，会在模块都没加载的机器上报"计数没开"，让人去改一个不存在的开关。
func diagnose(p ctProbe) AttributionStatus {
	acct := strings.TrimSpace(p.acct)
	switch {
	case acct == "":
		return AttributionStatus{Reason: reasonModuleMissing}
	case errors.Is(p.err, fs.ErrNotExist):
		return AttributionStatus{Reason: reasonNoProcfs}
	case errors.Is(p.err, fs.ErrPermission):
		return AttributionStatus{Reason: reasonNoPermission}
	case p.err != nil:
		return AttributionStatus{Reason: reasonReadFailed, Detail: p.err.Error()}
	case acct == "0":
		// 先于"表是空的"判：acct 关着时即使补上了跟踪规则，字节数照样是零
		return AttributionStatus{Reason: reasonAcctOff}
	case p.entries == 0:
		return AttributionStatus{Reason: reasonNotTracking}
	case p.counted == 0:
		return AttributionStatus{
			Reason: reasonNoCounters,
			Detail: fmt.Sprintf("%d 条连接都没有计数器", p.entries),
		}
	}
	return AttributionStatus{OK: true}
}

// 给 -once 用的一句话说明。面板有自己更完整的一份，这里只服务于登在机器上排查的人。
var reasonHint = map[string]string{
	reasonModuleMissing: "内核没有加载 nf_conntrack。执行 modprobe nf_conntrack，并写入 /etc/modules-load.d/ 让它开机加载",
	reasonNoProcfs:      "这个内核没有提供 /proc/net/nf_conntrack（Ubuntu 的内核默认如此），采集端读不到连接表",
	reasonNoPermission:  "读不了 /proc/net/nf_conntrack，采集端要以 root 运行",
	reasonReadFailed:    "读取 /proc/net/nf_conntrack 失败",
	reasonAcctOff:       "字节计数没开：sysctl -w net.netfilter.nf_conntrack_acct=1",
	reasonNotTracking:   "连接表是空的：没有任何 netfilter 规则在用 conntrack，内核不会跟踪连接",
	reasonNoCounters:    "计数刚打开，现有连接不会补上计数器，等新连接建立后就有数据了",
	reasonUnsupported:   "流量归因只支持 Linux",
}
