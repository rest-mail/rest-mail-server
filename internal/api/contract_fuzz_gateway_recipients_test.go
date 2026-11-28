package api

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestFuzzGatewayRecipientJSONContract(t *testing.T) {
	const path = "/api/v1/messages/deliver"
	const resource = "https://rest-mail.test/fuzz-findings.json"
	const bodyPointer = "/requestBody/content/application~1json/schema"
	const rawMessage = "TWVzc2FnZS1JRDogPGNvbnRyYWN0LXByb2JlQGV4YW1wbGUudGVzdD4NCkZyb206IE9yaWdpbmFsIDxvbGRAZXhhbXBsZS50ZXN0Pg0KU3ViamVjdDogaW1wb3J0ZWQNCg0KaGlzdG9yeQ0K"
	served := fuzzFindingDocument(t)
	operation := served["paths"].(map[string]any)[path].(map[string]any)["post"].(map[string]any)
	content := operation["requestBody"].(map[string]any)["content"].(map[string]any)
	bodySchema := content["application/json"].(map[string]any)["schema"].(map[string]any)
	// #2051, finding db4e90ed50953b07: the handler refuses NUL anywhere in the recipients,
	// so the description must too, and fuzz.pin-valid must still find address in the body.
	if properties, _ := bodySchema["properties"].(map[string]any); properties["address"] == nil {
		t.Error("the delivery body must hold its properties inline, where fuzz.pin-valid finds address")
	}

	router := describedRouters(t).Public
	for _, document := range []struct {
		name string
		doc  map[string]any
	}{{"served", served}, {"oracle", oracleDocument(t)}} {
		t.Run(document.name, func(t *testing.T) {
			compiler := fuzzFindingCompiler()
			if err := compiler.AddResource(resource, document.doc); err != nil {
				t.Fatal(err)
			}
			schema := fuzzFindingSchema(t, compiler, fuzzFindingPointer(path, "post")+bodyPointer)
			for _, field := range []string{"recipients_to", "recipients_cc"} {
				for _, value := range []any{nil, true, 42, "雪", "\\u0000", []any{}, map[string]any{"nested": []any{false, "雪"}}} {
					body := map[string]any{"address": "fuzz-recipient@contract-recipient.test", "raw_message": rawMessage, field: value}
					if err := schema.Validate(body); err != nil {
						t.Errorf("%s rejects NUL-free JSON %v: %v", field, value, err)
					}
				}
				for _, value := range []any{"\x00", map[string]any{"\x00": true}, []any{map[string]any{"nested": "\x00"}}} {
					body := map[string]any{"address": "fuzz-recipient@contract-recipient.test", "raw_message": rawMessage, field: value}
					if err := schema.Validate(body); err == nil {
						t.Errorf("%s admits NUL in %q", field, value)
					}
					if document.name == "served" {
						payload, err := json.Marshal(body)
						if err != nil {
							t.Fatal(err)
						}
						response := httptest.NewRecorder()
						request := httptest.NewRequest(http.MethodPost, path, bytes.NewReader(payload))
						request.Header.Set("Content-Type", "application/json")
						router.ServeHTTP(response, request)
						if response.Code != http.StatusUnprocessableEntity || !bytes.Contains(response.Body.Bytes(), []byte(`"`+field+`":"must not contain a NUL byte"`)) {
							t.Errorf("want 422 naming %s, got %d %s", field, response.Code, response.Body)
						}
					}
				}
			}
		})
	}
}
