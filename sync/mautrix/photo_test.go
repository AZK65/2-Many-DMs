// SPDX-License-Identifier: AGPL-3.0-or-later
package main

import (
	"bytes"
	"errors"
	"image"
	"image/jpeg"
	"io"
	"net/http"
	"strings"
	"testing"

	"go.mau.fi/mautrix-twitter/pkg/twittermeow/crypto"
)

const testPhoto = "https://ton.x.com/i/ton/data/dm/111/222/sample-_.jpg"

func TestDMPhotoRequest(t *testing.T) {
	for _, url := range []string{testPhoto, strings.Replace(testPhoto, "ton.x.com", "ton.twitter.com", 1)} {
		req, err := photoRequest(t.Context(), "100", request{Conversation: "100:200", PhotoURL: url})
		if err != nil || req.URL.String() != url || req.Method != http.MethodGet {
			t.Fatalf("invalid GET request: %v", err)
		}
	}
	for _, r := range []request{
		{Conversation: "200:300", PhotoURL: testPhoto},
		{Conversation: "100:200", PhotoURL: testPhoto, KeyVersion: "1"},
		{Conversation: "100:200", PhotoURL: testPhoto, AttachmentKeyInfo: &crypto.AttachmentKeyInfo{}},
	} {
		if _, err := photoRequest(t.Context(), "100", r); !errors.Is(err, errPhotoReference) {
			t.Fatal("accepted unrelated conversation or encrypted attachment")
		}
	}
	for _, url := range []string{
		strings.Replace(testPhoto, "https:", "http:", 1),
		strings.Replace(testPhoto, "ton.x.com", "ton.x.com.invalid", 1),
		strings.Replace(testPhoto, "ton.x.com", "ton.x.com@evil.invalid", 1),
		strings.Replace(testPhoto, "ton.x.com", "ton.x.com:8443", 1),
		strings.Replace(testPhoto, "dm/", "dm/%2e%2e/", 1),
		strings.Replace(testPhoto, "data/dm", "data/xchat_media", 1),
		testPhoto + "/../x", testPhoto + "?url=other", testPhoto + "#fragment",
	} {
		if _, err := photoRequest(t.Context(), "100", request{Conversation: "100:200", PhotoURL: url}); !errors.Is(err, errPhotoReference) {
			t.Errorf("accepted unsafe URL %s", url)
		}
	}
}

type photoTransport func(*http.Request) (*http.Response, error)

func (f photoTransport) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func TestDMPhotoResponse(t *testing.T) {
	var data bytes.Buffer
	if err := jpeg.Encode(&data, image.NewRGBA(image.Rect(0, 0, 5, 3)), nil); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name   string
		status int
		length int64
		body   io.Reader
		code   string
	}{
		{"image", 200, -1, bytes.NewReader(data.Bytes()), ""},
		{"html", 200, -1, strings.NewReader("<html>Sign in</html>"), "invalid_photo_data"},
		{"redirect", 302, 0, nil, "photo_download_failed"},
		{"forbidden", 403, 0, nil, "access_blocked"},
		{"limited", 429, 0, nil, "rate_limited"},
		{"too large", 200, maxAttachmentSize + 1, nil, "attachment_too_large"},
		{"unbounded stream", 200, -1, io.LimitReader(zeroStream{}, maxAttachmentSize+1), "attachment_too_large"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			req, err := photoRequest(t.Context(), "100", request{Conversation: "100:200", PhotoURL: testPhoto})
			if err != nil {
				t.Fatal(err)
			}
			calls := 0
			transport := photoTransport(func(r *http.Request) (*http.Response, error) {
				calls++
				if calls > 1 || r.URL.String() != testPhoto {
					t.Fatal("followed a redirect")
				}
				return &http.Response{StatusCode: tc.status, ContentLength: tc.length, Header: http.Header{"Location": {"https://elsewhere.invalid/"}}, Body: io.NopCloser(tc.body)}, nil
			})
			var buf boundedBuffer
			err = readPhoto(transport, req, &buf)
			if tc.code == "" {
				if err != nil || !bytes.Equal(buf.Bytes(), data.Bytes()) {
					t.Fatalf("photo changed: %v", err)
				}
			} else if err == nil || errorCode(err) != tc.code || buf.Len() > maxAttachmentSize {
				t.Fatalf("expected %s, got %v (%d bytes)", tc.code, err, buf.Len())
			}
		})
	}
}

type zeroStream struct{}

func (zeroStream) Read(b []byte) (int, error) { clear(b); return len(b), nil }
