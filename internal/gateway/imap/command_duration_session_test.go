package imap

import (
	"fmt"
	"strings"
	"testing"

	"github.com/prometheus/client_golang/prometheus"
	dto "github.com/prometheus/client_model/go"
)

// durationCounts reads restmail_imap_command_duration_seconds from the
// registry the process exports and returns the observation count per
// command label (#2117).
func durationCounts(t *testing.T) map[string]uint64 {
	t.Helper()
	families, err := prometheus.DefaultGatherer.Gather()
	if err != nil {
		t.Fatalf("gather: %v", err)
	}
	counts := map[string]uint64{}
	for _, f := range families {
		if f.GetName() != "restmail_imap_command_duration_seconds" {
			continue
		}
		for _, m := range f.GetMetric() {
			var cmd string
			for _, l := range m.GetLabel() {
				if l.GetName() == "command" {
					cmd = l.GetValue()
				}
			}
			counts[cmd] = histCount(m)
		}
	}
	return counts
}

func histCount(m *dto.Metric) uint64 { return m.GetHistogram().GetSampleCount() }

// Real commands sent over a gateway session are observed in
// restmail_imap_command_duration_seconds under their own name; a command the
// gateway does not implement is refused (BAD) and observed as "other", never
// under the name of a real command.
func TestIMAPCommandDurationThroughTheSession(t *testing.T) {
	before := durationCounts(t)
	c, _ := dialID(t)

	c.do("a1", "LOGIN jorg@example.test pw")
	c.do("a2", "SELECT INBOX")
	c.do("a3", "FETCH 1 FLAGS")
	c.do("a4", "NOOP")
	if _, err := fmt.Fprint(c.conn, "a5 XYZZY now\r\n"); err != nil {
		t.Fatal(err)
	}
	if reply := c.read(); !strings.HasPrefix(reply, "a5 BAD") {
		t.Fatalf("unknown command reply: %q", reply)
	}
	c.do("a6", "LOGOUT")

	after := durationCounts(t)
	for _, cmd := range []string{"LOGIN", "SELECT", "FETCH", "NOOP"} {
		if got := after[cmd] - before[cmd]; got != 1 {
			t.Errorf("%s observed %d times, want 1", cmd, got)
		}
	}
	if got := after["other"] - before["other"]; got != 1 {
		t.Errorf("refused XYZZY observed under other %d times, want 1", got)
	}
	if _, ok := after["XYZZY"]; ok {
		t.Error("a client-chosen command name became its own series")
	}
}
