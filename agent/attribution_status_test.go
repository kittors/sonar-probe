package main

import (
	"errors"
	"io/fs"
	"os"
	"testing"
)

func TestDiagnose(t *testing.T) {
	cases := []struct {
		name  string
		probe ctProbe
		want  string // 空串 = 可用
	}{
		{"一切正常", ctProbe{acct: "1\n", entries: 120, counted: 118}, ""},
		{"模块没加载", ctProbe{err: &fs.PathError{Op: "open", Err: fs.ErrNotExist}}, reasonModuleMissing},
		{"内核没有这个接口", ctProbe{acct: "1\n", err: &fs.PathError{Op: "open", Err: fs.ErrNotExist}}, reasonNoProcfs},
		{"不是 root", ctProbe{acct: "1\n", err: &fs.PathError{Op: "open", Err: os.ErrPermission}}, reasonNoPermission},
		{"读到一半出错", ctProbe{acct: "1\n", err: errors.New("input/output error")}, reasonReadFailed},
		{"计数没开", ctProbe{acct: "0\n", entries: 274}, reasonAcctOff},
		// 两个问题同时存在时先报计数：补了跟踪规则而不开计数，字节数照样是零
		{"计数没开且表是空的", ctProbe{acct: "0\n"}, reasonAcctOff},
		// 开关是运行期关掉的，老连接还留着计数器 —— 新连接已经不记账了
		{"中途被关掉", ctProbe{acct: "0\n", entries: 50, counted: 50}, reasonAcctOff},
		{"没有规则在跟踪", ctProbe{acct: "1\n"}, reasonNotTracking},
		{"刚打开开关", ctProbe{acct: "1\n", entries: 40}, reasonNoCounters},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			got := diagnose(c.probe)
			if got.OK != (c.want == "") || got.Reason != c.want {
				t.Fatalf("期望原因 %q，实际 %+v", c.want, got)
			}
			if !got.OK && reasonHint[got.Reason] == "" {
				t.Fatalf("%s 没有配说明文字", got.Reason)
			}
		})
	}
}
