//go:build windows

package main

import (
	"syscall"
	"unsafe"
)

var (
	winmm                     = syscall.NewLazyDLL("winmm.dll")
	kernel32                  = syscall.NewLazyDLL("kernel32.dll")
	procTimeBeginPeriod       = winmm.NewProc("timeBeginPeriod")
	procTimeEndPeriod         = winmm.NewProc("timeEndPeriod")
	procGetCurrentProcess     = kernel32.NewProc("GetCurrentProcess")
	procSetPriorityClass      = kernel32.NewProc("SetPriorityClass")
	procSetProcessInformation = kernel32.NewProc("SetProcessInformation")
)

type processPowerThrottlingState struct {
	Version     uint32
	ControlMask uint32
	StateMask   uint32
}

// enableHighResTimer raises Windows timer resolution to 1ms (from default 15.6ms)
// and boosts process priority / disables Windows 11 EcoQoS so foreground apps or games
// never starve WebRTC packet delivery (R3-06).
func enableHighResTimer() func() {
	if cur, _, _ := procGetCurrentProcess.Call(); cur != 0 {
		const aboveNormalPriorityClass = 0x00008000
		const processPowerThrottling = 4
		const powerThrottlingExecutionSpeed = 0x1
		_, _, _ = procSetPriorityClass.Call(cur, aboveNormalPriorityClass)
		if procSetProcessInformation.Find() == nil {
			st := processPowerThrottlingState{
				Version:     1,
				ControlMask: powerThrottlingExecutionSpeed,
				StateMask:   0,
			}
			_, _, _ = procSetProcessInformation.Call(cur, processPowerThrottling, uintptr(unsafe.Pointer(&st)), unsafe.Sizeof(st))
		}
	}
	r, _, _ := procTimeBeginPeriod.Call(1)
	if r == 0 {
		return func() {
			_, _, _ = procTimeEndPeriod.Call(1)
		}
	}
	return func() {}
}
