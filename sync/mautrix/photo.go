// SPDX-License-Identifier: AGPL-3.0-or-later
package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"image"
	"io"
	"net/http"
	"regexp"

	"go.mau.fi/mautrix-twitter/pkg/twittermeow"
)

var (
	errPhotoReference = errors.New("invalid photo reference")
	errPhotoData      = errors.New("invalid photo data")
	errPhotoDownload  = errors.New("photo download failed")
)

// Only send session cookies to X's own DM attachment path. Match the full
// raw URL so encoded paths, userinfo, extra ports and arbitrary hosts fail.
var dmPhotoURL = regexp.MustCompile(`^https://ton[.](x|twitter)[.]com/i/ton/data/dm/[0-9]{1,20}/[0-9]{1,20}/[a-zA-Z0-9_-][a-zA-Z0-9_+=.-]{0,511}$`)

func photoRequest(ctx context.Context, self string, r request) (*http.Request, error) {
	if !validChat(self, r.Conversation) || r.KeyVersion != "" || r.AttachmentKeyInfo != nil || !dmPhotoURL.MatchString(r.PhotoURL) {
		return nil, errPhotoReference
	}
	return http.NewRequestWithContext(ctx, http.MethodGet, r.PhotoURL, nil)
}

func downloadPhoto(ctx context.Context, c *twittermeow.Client, r request, buf *boundedBuffer) error {
	req, err := photoRequest(ctx, c.GetCurrentUserID(), r)
	if err != nil {
		return err
	}
	req.Header = c.GetBaseHeaders()
	req.Header.Set("Cookie", c.GetCookieString())
	return readPhoto(c.HTTP.Transport, req, buf)
}

func readPhoto(transport http.RoundTripper, req *http.Request, buf *boundedBuffer) error {
	client := http.Client{Transport: transport, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	resp, err := client.Do(req)
	if err != nil {
		// A transport error can include the private URL.
		if req.Context().Err() != nil {
			return req.Context().Err()
		}
		return errPhotoDownload
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("%w: HTTP %d", errPhotoDownload, resp.StatusCode)
	}
	if resp.ContentLength > maxAttachmentSize {
		return errAttachmentTooLarge
	}
	// Hide bytes.Buffer.ReadFrom so every chunk goes through boundedBuffer.Write.
	if _, err = io.Copy(struct{ io.Writer }{buf}, resp.Body); err != nil {
		return err
	}
	cfg, _, err := image.DecodeConfig(bytes.NewReader(buf.Bytes()))
	if err != nil || cfg.Width <= 0 || cfg.Height <= 0 {
		return errPhotoData
	}
	return nil
}
