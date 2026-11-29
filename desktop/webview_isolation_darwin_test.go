//go:build webviewtest

package main

import (
	"context"
	"crypto/rand"
	_ "embed"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/modelcontextprotocol/go-sdk/mcp"
)

//go:embed testdata/webview_isolation.js
var webviewProbe string

func TestWebviewTokenIsolation(t *testing.T) {
	access := "desk09-access-" + rand.Text()
	refresh := "desk09-refresh-" + rand.Text()
	var mu sync.Mutex
	authorizations := make(map[string][]string)
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		authorizations[r.URL.Path] = append(authorizations[r.URL.Path], r.Header.Get("Authorization"))
		mu.Unlock()

		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/api/v1/auth/login":
			fmt.Fprintf(w, `{"data":{"access_token":%q,"refresh_token":%q,"expires_in":3600,"user":{"id":42}}}`, access, refresh)
		case "/api/v1/desk09/probe":
			w.Header().Set("Authorization", "Bearer "+access)
			w.Header().Set("Set-Cookie", "restmail_access="+access+"; Path=/")
			w.Header().Set("Content-Disposition", "inline; filename="+access)
			fmt.Fprintf(w, `{"data":{"subject":"desk09 fixture","access_token":%q,"reflected":%q}}`, access, access)
		case "/restmail/desk09/download":
			w.Header().Set("Content-Type", "text/plain")
			w.Header().Set("X-Reflected-Token", access)
			fmt.Fprintf(w, "desk09 download %s", access)
		default:
			// The app may load account metadata in the background.
			io.WriteString(w, `{"data":[]}`)
		}
	}))
	defer upstream.Close()

	dir := t.TempDir()
	executable := filepath.Join(dir, "RESTMail")
	build := exec.CommandContext(t.Context(), "go", "build", "-tags", "mcp", "-o", executable, ".")
	if output, err := build.CombinedOutput(); err != nil {
		t.Fatalf("build Wails inspection app: %v\n%s", err, output)
	}

	ctx, cancel := context.WithTimeout(t.Context(), 45*time.Second)
	defer cancel()
	client := startWebviewTestApp(t, ctx, dir, executable)
	server := strings.Replace(upstream.URL, "127.0.0.1", "localhost", 1)

	baseline := evalWebview(t, ctx, client, "const server = "+strconv.Quote(server)+";\n"+webviewProbe)
	expected := []string{"fetch responses", "document.cookie", "localStorage", "sessionStorage", "window globals", "session bindings", "UI bridge"}
	if len(baseline) != len(expected) {
		t.Fatalf("webview reported %d of %d surfaces", len(baseline), len(expected))
	}
	for _, name := range expected {
		if _, ok := baseline[name]; !ok {
			t.Fatalf("webview did not inspect %s", name)
		}
	}
	if leaks := tokenLeaks(baseline, access, refresh); len(leaks) != 0 {
		t.Fatalf("webview exposed a credential through %v", leaks)
	}

	mu.Lock()
	for _, path := range []string{"/api/v1/desk09/probe", "/restmail/desk09/download"} {
		if values := authorizations[path]; len(values) != 1 || values[0] != "Bearer "+access {
			t.Errorf("%s did not receive exactly one native bearer credential", path)
		}
	}
	if values := authorizations["/api/v1/auth/login"]; len(values) != 1 || values[0] != "" {
		t.Error("expected one native sign-in without a bearer credential")
	}
	mu.Unlock()
	t.Log("Native sign-in and proxy verified against the upstream. WKWebView checked all seven surfaces.")

	// Inject only after the clean run, and exercise the same storage reader
	// and the same Go assertion with a deliberately exposed fixture token.
	control := evalWebview(t, ctx, client, "const controlToken = "+strconv.Quote(access)+";\n"+webviewProbe)
	if leaks := tokenLeaks(control, access, refresh); !slices.Equal(leaks, []string{"sessionStorage"}) {
		t.Fatal("positive control did not detect the token in sessionStorage")
	}
	t.Log("Positive control detected the deliberately exposed token in sessionStorage.")
}

func tokenLeaks(surfaces map[string]string, secrets ...string) []string {
	var leaks []string
	for surface, observed := range surfaces {
		for _, secret := range secrets {
			if strings.Contains(observed, secret) {
				leaks = append(leaks, surface)
				break
			}
		}
	}
	slices.Sort(leaks)
	return leaks
}

func startWebviewTestApp(t *testing.T, ctx context.Context, dir, executable string) *mcp.ClientSession {
	t.Helper()
	cmd := exec.CommandContext(ctx, executable)
	cmd.Env = append(os.Environ(),
		isolatedInstanceEnv+"=desk09-"+strings.ToLower(rand.Text()[:16]),
		"HOME="+dir, "TMPDIR="+dir, "FRONTEND_DEVSERVER_URL=",
		"RESTMAIL_DESKTOP_MCP_DISCOVERY="+filepath.Join(dir, "restmail-mcp.json"),
		"RESTMAIL_DESKTOP_MCP_PORT=",
		"WAILS_MCP_HOST=127.0.0.1", "WAILS_MCP_PORT=0", "WAILS_MCP_HIDE_CURSOR=1",
	)
	key := rand.Text()
	cmd.Env = append(cmd.Env, "WAILS_MCP_TOKEN="+key)

	logPath := filepath.Join(dir, "app.log")
	appLog, err := os.Create(logPath)
	if err != nil {
		t.Fatal(err)
	}
	defer appLog.Close()
	cmd.Stdout, cmd.Stderr = appLog, appLog
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	done := make(chan struct{})
	go func() {
		_ = cmd.Wait()
		close(done)
	}()
	t.Cleanup(func() {
		_ = cmd.Process.Kill()
		<-done
		if t.Failed() {
			output, _ := os.ReadFile(logPath)
			t.Logf("Wails app output:\n%s", output)
		}
	})

	// Wails reports the OS-assigned inspector port in its startup log.
	endpoint := regexp.MustCompile(`MCP server started[^\n]*(http://127\.0\.0\.1:[0-9]+/mcp)`)
	ticker := time.NewTicker(100 * time.Millisecond)
	defer ticker.Stop()
	for {
		output, err := os.ReadFile(logPath)
		if err != nil {
			t.Fatal(err)
		}
		if match := endpoint.FindStringSubmatch(string(output)); match != nil {
			client := mcp.NewClient(&mcp.Implementation{Name: "desk09-webview-test", Version: "1"}, nil)
			transport := &mcp.StreamableClientTransport{
				Endpoint:             match[1],
				HTTPClient:           &http.Client{Transport: inspectorAuth{key: key}},
				DisableStandaloneSSE: true,
			}
			session, err := client.Connect(ctx, transport, nil)
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { _ = session.Close() })
			return session
		}
		select {
		case <-done:
			t.Fatal("Wails exited before starting its inspector")
		case <-ctx.Done():
			t.Fatal("Wails inspector did not start")
		case <-ticker.C:
		}
	}
}

type inspectorAuth struct{ key string }

func (transport inspectorAuth) RoundTrip(request *http.Request) (*http.Response, error) {
	request = request.Clone(request.Context())
	request.Header.Set("Authorization", "Bearer "+transport.key)
	return http.DefaultTransport.RoundTrip(request)
}

func evalWebview(t *testing.T, ctx context.Context, client *mcp.ClientSession, js string) map[string]string {
	t.Helper()
	result, err := client.CallTool(ctx, &mcp.CallToolParams{
		Name: "js_eval", Arguments: map[string]any{
			"window": "main", "timeout_ms": 20000,
			"js": "try {\n" + js + "\n} catch (error) { return { probeError: String(error) }; }",
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(result.Content) != 1 {
		t.Fatalf("expected one WebView result, got %d", len(result.Content))
	}
	content, ok := result.Content[0].(*mcp.TextContent)
	if !ok {
		t.Fatal("expected a text WebView result")
	}
	if result.IsError {
		t.Fatalf("WKWebView evaluation failed: %s", content.Text)
	}
	var surfaces map[string]string
	if err := json.Unmarshal([]byte(content.Text), &surfaces); err != nil {
		t.Fatal(err)
	}
	if errorMessage, ok := surfaces["probeError"]; ok {
		t.Fatalf("WKWebView probe failed: %s", errorMessage)
	}
	return surfaces
}
