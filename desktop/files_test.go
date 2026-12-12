package main

import (
	"bytes"
	"encoding/base64"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestSaveAttachmentAsksDialogThenWritesExactBytes(t *testing.T) {
	want := []byte{0x00, 0xff, 'P', 'D', 'F', '\r', '\n', 0x80, 0x01}
	target := filepath.Join(t.TempDir(), "chosen.bin")
	var asked []string
	files := &Files{pickSavePath: func(name string) (string, error) {
		asked = append(asked, name)
		return target, nil
	}}
	if err := files.SaveAttachment("../../etc/report.pdf", base64.StdEncoding.EncodeToString(want)); err != nil {
		t.Fatal(err)
	}
	if len(asked) != 1 || asked[0] != "report.pdf" {
		t.Fatalf("dialog calls = %v, want one call suggesting the base name report.pdf", asked)
	}
	got, err := os.ReadFile(target)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(got, want) {
		t.Fatalf("saved %x, want %x", got, want)
	}
}

func TestSaveAttachmentWritesNothingWhenDialogCancelled(t *testing.T) {
	dir := t.TempDir()
	chdir(t, dir)
	for name, pick := range map[string]func(string) (string, error){
		"empty path": func(string) (string, error) { return "", nil },
		"error":      func(string) (string, error) { return "", errors.New("dialog failed") },
	} {
		t.Run(name, func(t *testing.T) {
			files := &Files{pickSavePath: pick}
			_ = files.SaveAttachment("report.pdf", base64.StdEncoding.EncodeToString([]byte("secret")))
			entries, err := os.ReadDir(dir)
			if err != nil {
				t.Fatal(err)
			}
			if len(entries) != 0 {
				t.Fatalf("cancelled save wrote %d file(s) into the working directory", len(entries))
			}
		})
	}
}

func chdir(t *testing.T, dir string) {
	t.Helper()
	old, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Chdir(dir); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chdir(old) })
}

func TestNativeSaveRejectsInvalidDataBeforeOpeningDialog(t *testing.T) {
	files := &Files{}
	if err := files.SaveAttachment("test.txt", "not-base64!"); err == nil {
		t.Fatal("invalid base64 was accepted")
	}
}

func TestNativeSaveRejectsOversizedDataBeforeOpeningDialog(t *testing.T) {
	files := &Files{}
	if err := files.SaveAttachment("test.txt", strings.Repeat("A", base64.StdEncoding.EncodedLen(maxAttachmentBytes)+1)); err == nil {
		t.Fatal("oversized attachment was accepted")
	}
}
