//go:build linux || darwin

package main

import (
	"net"
	"os"
	"syscall"
)

// listenPing 打开一个无特权的 ICMP 套接字。标准库没有现成的入口，得自己建好再包起来。
func listenPing(v6 bool) (net.PacketConn, error) {
	family, proto := syscall.AF_INET, syscall.IPPROTO_ICMP
	if v6 {
		family, proto = syscall.AF_INET6, syscall.IPPROTO_ICMPV6
	}
	fd, err := syscall.Socket(family, syscall.SOCK_DGRAM, proto)
	if err != nil {
		return nil, os.NewSyscallError("socket", err)
	}
	syscall.CloseOnExec(fd)
	if err := syscall.SetNonblock(fd, true); err != nil {
		_ = syscall.Close(fd)
		return nil, os.NewSyscallError("setnonblock", err)
	}
	f := os.NewFile(uintptr(fd), "ping")
	defer f.Close()
	// FilePacketConn 会复制一份描述符，上面那份可以放心关掉
	return net.FilePacketConn(f)
}
