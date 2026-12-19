package main

import (
	"os/exec"
	"runtime"
	"testing"
	"time"
	"unsafe"
)

func TestWin32StructSizes(t *testing.T) {
	if runtime.GOARCH == "amd64" {
		if got := unsafe.Sizeof(jobObjectExtendedLimitInfo{}); got != 144 {
			t.Fatalf("jobObjectExtendedLimitInfo size = %d, want 144 on amd64", got)
		}
		if got := unsafe.Sizeof(spDevInfoData{}); got != 32 {
			t.Fatalf("spDevInfoData size = %d, want 32 on amd64", got)
		}
	}
	if got := unsafe.Sizeof(spClassInstallHeader{}); got != 8 {
		t.Fatalf("spClassInstallHeader size = %d, want 8", got)
	}
	if got := unsafe.Sizeof(spPropChangeParams{}); got != 20 {
		t.Fatalf("spPropChangeParams size = %d, want 20", got)
	}
}

func TestIsMttVddText(t *testing.T) {
	positives := []string{
		`ROOT\MTTVDD\0000`,
		"Virtual Display Driver",
		"MikeTheTech Virtual Display",
		"mttvdd adapter",
	}
	for _, s := range positives {
		if !isMttVddText(s) {
			t.Errorf("isMttVddText(%q) = false, want true", s)
		}
	}
	negatives := []string{
		`PCI\VEN_10DE&DEV_25A0\0000 NVIDIA GeForce RTX 3050`,
		`PCI\VEN_8086&DEV_9A49\0000 Intel(R) UHD Graphics`,
		"",
	}
	for _, s := range negatives {
		if isMttVddText(s) {
			t.Errorf("isMttVddText(%q) = true, want false", s)
		}
	}
}

func TestSetupProcessJobObject(t *testing.T) {
	ok := setupProcessJobObject()
	if !ok {
		t.Fatalf("setupProcessJobObject() returned false; expected Job Object creation & assignment to succeed on Windows")
	}
	if processJobHandle == 0 {
		t.Fatalf("processJobHandle is 0 after setupProcessJobObject()")
	}
}

func TestFindVddDeviceSetupAPIFastAndNoPnputil(t *testing.T) {
	start := time.Now()
	info, ok := findVddDeviceSetupAPI()
	elapsed := time.Since(start)
	if !ok {
		t.Fatalf("findVddDeviceSetupAPI() returned ok=false")
	}
	if info.QueryMethod != "setupapi" {
		t.Fatalf("QueryMethod = %q, want %q", info.QueryMethod, "setupapi")
	}
	if elapsed > 500*time.Millisecond {
		t.Fatalf("findVddDeviceSetupAPI() took %v, expected <500ms", elapsed)
	}
	t.Logf("SetupAPI query completed in %v -> found=%v status=%q instanceId=%q problem=%q",
		elapsed, info.Found, info.Status, info.InstanceID, info.Problem)
}

func TestJobObjectKillsChildOnClose(t *testing.T) {
	// Spawn a short-lived cmd child in its own dedicated test Job Object with KILL_ON_JOB_CLOSE,
	// verify closing the job handle immediately terminates the child process.
	hJob, _, _ := procCreateJobObjectW.Call(0, 0)
	if hJob == 0 {
		t.Fatalf("CreateJobObjectW failed")
	}
	var info jobObjectExtendedLimitInfo
	info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
	ok, _, _ := procSetInformationJobObject.Call(
		hJob,
		JobObjectExtendedLimitInformation,
		uintptr(unsafe.Pointer(&info)),
		unsafe.Sizeof(info),
	)
	if ok == 0 {
		t.Fatalf("SetInformationJobObject failed")
	}

	cmd := exec.Command("cmd.exe", "/c", "ping -n 30 127.0.0.1 >nul")
	if err := cmd.Start(); err != nil {
		t.Fatalf("start child failed: %v", err)
	}
	// Open handle to child and assign to hJob via process handle
	// Since we can simply close hJob after assigning current process's child, verify via helper process handle:
	// Wait: use syscall.OpenProcess to assign the child directly!
	const PROCESS_SET_QUOTA = 0x0100
	const PROCESS_TERMINATE = 0x0001
	hChild, err := openProcessForJob(uint32(cmd.Process.Pid), PROCESS_SET_QUOTA|PROCESS_TERMINATE)
	if err != nil {
		_ = cmd.Process.Kill()
		t.Fatalf("OpenProcess failed: %v", err)
	}
	assigned, _, _ := procAssignProcessToJobObject.Call(hJob, hChild)
	closeWinHandle(hChild)
	if assigned == 0 {
		_ = cmd.Process.Kill()
		closeWinHandle(hJob)
		t.Fatalf("AssignProcessToJobObject failed")
	}

	// Closing hJob must terminate the child immediately!
	closeWinHandle(hJob)
	waitDone := make(chan error, 1)
	go func() { waitDone <- cmd.Wait() }()
	select {
	case <-waitDone:
		// Child terminated as expected!
	case <-time.After(3 * time.Second):
		_ = cmd.Process.Kill()
		t.Fatalf("child process survived Job Object close (orphan leak!)")
	}
}

func openProcessForJob(pid uint32, access uint32) (uintptr, error) {
	procOpenProcess := kernel32.NewProc("OpenProcess")
	h, _, err := procOpenProcess.Call(uintptr(access), 0, uintptr(pid))
	if h == 0 {
		return 0, err
	}
	return h, nil
}

func closeWinHandle(h uintptr) {
	procCloseHandle := kernel32.NewProc("CloseHandle")
	procCloseHandle.Call(h)
}

func TestOptimizeVddXmlBytesDisablesHighRamFlags(t *testing.T) {
	sample := `<vdd_settings>
	<colour><SDR10bit>true</SDR10bit><HDRPlus>true</HDRPlus></colour>
	<iddcx><D3D12SwapChain>true</D3D12SwapChain><fp16_surface_support>true</fp16_surface_support></iddcx>
</vdd_settings>`
	out, changed := optimizeVddXmlBytes([]byte(sample))
	if !changed {
		t.Fatalf("expected changed=true")
	}
	s := string(out)
	for _, want := range []string{
		"<SDR10bit>false</SDR10bit>",
		"<HDRPlus>false</HDRPlus>",
		"<D3D12SwapChain>false</D3D12SwapChain>",
		"<fp16_surface_support>false</fp16_surface_support>",
	} {
		if !containsStr(s, want) {
			t.Fatalf("expected %s in optimized XML, got:\n%s", want, s)
		}
	}
	// Second pass must be idempotent
	_, changed2 := optimizeVddXmlBytes(out)
	if changed2 {
		t.Fatalf("second optimize pass must report changed=false")
	}
}

func TestNativeEnumDisplaysAndStructSizes(t *testing.T) {
	if sz := unsafe.Sizeof(MONITORINFOEXW{}); sz != 104 {
		t.Fatalf("MONITORINFOEXW size = %d, want 104", sz)
	}
	if sz := unsafe.Sizeof(WINDOWPLACEMENT{}); sz != 44 {
		t.Fatalf("WINDOWPLACEMENT size = %d, want 44", sz)
	}
	displays := listDisplaysNative()
	t.Logf("listDisplaysNative returned %d display(s)", len(displays))
	wins := listWindowsNative()
	t.Logf("listWindowsNative returned %d window(s)", len(wins))
}

func containsStr(haystack, needle string) bool {
	return len(needle) == 0 || (len(haystack) >= len(needle) && (func() bool {
		for i := 0; i+len(needle) <= len(haystack); i++ {
			if haystack[i:i+len(needle)] == needle {
				return true
			}
		}
		return false
	})())
}
