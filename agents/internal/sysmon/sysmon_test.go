package sysmon

import (
	"fmt"
	"sync"
	"testing"
)

func TestParseProcStatCPU(t *testing.T) {
	raw1 := "cpu  1000 0 200 8000 500 0 0 0 0 0\ncpu0 500 0 100 4000 250 0 0 0 0 0\n"
	idle1, total1, ok := ParseProcStatCPU(raw1)
	if !ok {
		t.Fatalf("expected ok=true")
	}
	if idle1 != 8500 || total1 != 9700 {
		t.Fatalf("got idle=%d total=%d, want 8500/9700", idle1, total1)
	}

	raw2 := "cpu  1200 0 300 8500 500 0 0 0 0 0\n"
	idle2, total2, ok := ParseProcStatCPU(raw2)
	if !ok {
		t.Fatalf("expected ok=true for second sample")
	}
	if total2 <= total1 {
		t.Fatalf("expected total2 > total1")
	}
	pct := (float64(total2-total1) - float64(idle2-idle1)) / float64(total2-total1) * 100
	if pct < 37.0 || pct > 38.0 {
		t.Fatalf("unexpected delta cpuPercent %.2f, want ~37.5", pct)
	}
}

func TestParseProcMeminfo(t *testing.T) {
	raw := `MemTotal:        2048000 kB
MemFree:          120000 kB
MemAvailable:    1024000 kB
Buffers:           50000 kB
Cached:           800000 kB
`
	used, total := ParseProcMeminfo(raw)
	if total != 2048000*1024 {
		t.Fatalf("total mismatch: got %d", total)
	}
	if used != 1024000*1024 {
		t.Fatalf("used mismatch: got %d", used)
	}

	// Fallback when MemAvailable is absent
	rawNoAvail := `MemTotal:        1000 kB
MemFree:          200 kB
Buffers:           50 kB
Cached:           150 kB
`
	used2, total2 := ParseProcMeminfo(rawNoAvail)
	if total2 != 1000*1024 || used2 != 600*1024 {
		t.Fatalf("fallback meminfo mismatch: used=%d total=%d", used2, total2)
	}
}

func TestParseProcNetDev(t *testing.T) {
	raw := `Inter-|   Receive                                                |  Transmit
 face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed
    lo: 1000000    1000    0    0    0     0          0         0  1000000    1000    0    0    0     0       0          0
  eth0: 5000000    5000    0    0    0     0          0         0  2000000    2000    0    0    0     0       0          0
 docker0: 250000    200    0    0    0     0          0         0   125000     100    0    0    0     0       0          0
`
	rx, tx := ParseProcNetDev(raw)
	if rx != 5250000 || tx != 2125000 {
		t.Fatalf("net dev mismatch: rx=%d tx=%d", rx, tx)
	}
}

func TestParseProcUptime(t *testing.T) {
	if got := ParseProcUptime("12345.67 9876.54\n"); got != 12345 {
		t.Fatalf("uptime mismatch: got %d", got)
	}
}

func TestRingLogCapacityAndConcurrency(t *testing.T) {
	rl := NewRingLog(50)
	for i := 1; i <= 65; i++ {
		_, _ = fmt.Fprintf(rl, "line %d\n", i)
	}
	lines := rl.Lines()
	if len(lines) != 50 {
		t.Fatalf("expected 50 lines, got %d", len(lines))
	}
	if lines[0] != "line 16" || lines[49] != "line 65" {
		t.Fatalf("unexpected ring bounds: first=%q last=%q", lines[0], lines[49])
	}

	// Partial chunk + concurrent writes
	_, _ = rl.Write([]byte("partial-start "))
	_, _ = rl.Write([]byte("partial-end\r\n"))
	lines = rl.Lines()
	if lines[len(lines)-1] != "partial-start partial-end" {
		t.Fatalf("unexpected partial line join: %q", lines[len(lines)-1])
	}

	var wg sync.WaitGroup
	for g := 0; g < 8; g++ {
		wg.Add(1)
		go func(id int) {
			defer wg.Done()
			for j := 0; j < 20; j++ {
				rl.AppendLine(fmt.Sprintf("worker %d-%d", id, j))
			}
		}(g)
	}
	wg.Wait()
	if got := len(rl.Lines()); got != 50 {
		t.Fatalf("expected 50 lines after concurrent appends, got %d", got)
	}
}
