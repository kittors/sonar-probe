//go:build !linux && !darwin

package main

import (
	"net"
	"os"
)

func listenPing(bool) (net.PacketConn, error) { return nil, os.ErrPermission }
