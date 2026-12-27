// SPDX-License-Identifier: AGPL-3.0-or-later
package main

import (
	"bytes"
	"context"
	"errors"
	"image"
	_ "image/gif"
	_ "image/jpeg"
	_ "image/png"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"

	"go.mau.fi/mautrix-twitter/pkg/twittermeow"
	"go.mau.fi/mautrix-twitter/pkg/twittermeow/data/payload"
	"go.mau.fi/mautrix-twitter/pkg/twittermeow/data/response"
)

type outgoingMedia struct {
	File string `json:"file"`
	Name string `json:"name"`
	Type string `json:"type"`
}
type outgoingReply struct {
	ID       string `json:"id"`
	Sequence string `json:"sequence"`
	Sender   string `json:"sender"`
	Name     string `json:"name"`
	Text     string `json:"text"`
}
type messageSender interface {
	GetCurrentUserID() string
	RefreshConversationKeys(context.Context, string) error
	UploadXChatMedia(context.Context, string, string, []byte) (*twittermeow.XChatMediaUploadResult, error)
	SendEncryptedMessage(context.Context, twittermeow.SendEncryptedMessageOpts) (*response.SendMessageMutationResponse, error)
}

var nativeUUID = regexp.MustCompile(`(?i)^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$`)
var numericID = regexp.MustCompile(`^[1-9][0-9]{0,23}$`)

func (q *outgoingReply) preview() (*payload.ReplyingToPreview, error) {
	if q == nil {
		return nil, nil
	}
	if (!nativeUUID.MatchString(q.ID) && !numericID.MatchString(q.ID)) ||
		(q.Sequence != "" && !numericID.MatchString(q.Sequence)) {
		return nil, errors.New("invalid quote identity")
	}
	p := &payload.ReplyingToPreview{ReplyingToMessageId: &q.ID}
	if q.Sequence != "" {
		p.ReplyingToMessageSequenceId = &q.Sequence
	}
	if q.Text != "" {
		p.MessageText = &q.Text
	}
	if q.Name != "" {
		p.SenderDisplayName = &q.Name
	}
	if q.Sender != "" {
		sender, err := strconv.ParseInt(q.Sender, 10, 64)
		if err != nil || sender <= 0 {
			return nil, errors.New("invalid quote sender")
		}
		p.SenderId = &sender
	}
	return p, nil
}

// Read only the worker's staged upload. No arbitrary paths, URLs or media
// bytes in the line-based RPC. The display name is never a filesystem path.
func (m outgoingMedia) read(dir string) ([]byte, *payload.MediaAttachment, error) {
	const max = 25 << 20
	invalid := errors.New("invalid X attachment")
	if !filepath.IsLocal(m.File) || filepath.Base(m.File) != m.File ||
		strings.ContainsAny(m.File+m.Name, "/\\\x00\r\n") || m.Name == "" {
		return nil, nil, invalid
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		return nil, nil, err
	}
	defer root.Close()
	stat, err := root.Lstat(m.File)
	if err != nil || !stat.Mode().IsRegular() || stat.Size() < 1 || stat.Size() > max {
		return nil, nil, invalid
	}
	file, err := root.Open(m.File)
	if err != nil {
		return nil, nil, err
	}
	defer file.Close()
	opened, err := file.Stat()
	if err != nil || !os.SameFile(stat, opened) {
		return nil, nil, invalid
	}
	data, err := io.ReadAll(io.LimitReader(file, max+1))
	size := int64(len(data))
	if err != nil || size != stat.Size() {
		return nil, nil, invalid
	}

	mime := http.DetectContentType(data)
	kind := int32(payload.MediaTypeImage)
	meta := &payload.MediaAttachment{Filename: &m.Name, FilesizeBytes: &size, Type: &kind}
	switch m.Type {
	case "image":
		switch mime {
		case "image/jpeg", "image/png", "image/gif":
			config, _, err := image.DecodeConfig(bytes.NewReader(data))
			if err != nil || config.Width < 1 || config.Height < 1 {
				return nil, nil, invalid
			}
			w, h := int64(config.Width), int64(config.Height)
			meta.Dimensions = &payload.MediaDimensions{Width: &w, Height: &h}
			if mime == "image/gif" {
				kind = int32(payload.MediaTypeGif)
			}
		case "image/webp":
		default:
			// ISO base media images (including photos from Apple devices).
			if len(data) < 12 || string(data[4:8]) != "ftyp" {
				return nil, nil, invalid
			}
			switch string(data[8:12]) {
			case "heic", "heix", "avif", "mif1":
			default:
				return nil, nil, invalid
			}
		}
	case "video":
		if mime != "video/mp4" && mime != "video/webm" && !(len(data) >= 12 && string(data[4:12]) == "ftypqt  ") {
			return nil, nil, invalid
		}
		kind = int32(payload.MediaTypeVideo)
	default:
		return nil, nil, invalid
	}
	return data, meta, nil
}

// Upload and key retrieval are pre-dispatch. After invoking Send, require
// a receipt for this exact mutation before reporting a confirmed message.
func dispatchMessage(ctx context.Context, client messageSender, r request, dir string) (any, bool, error) {
	left, right, _ := strings.Cut(r.Conversation, ":")
	self := client.GetCurrentUserID()
	if !nativeUUID.MatchString(r.MessageID) || (r.Media == nil && strings.TrimSpace(r.Text) == "") ||
		(!groupRequestID.MatchString(r.Conversation) && (!directRequestID.MatchString(r.Conversation) || (self != left && self != right))) {
		return nil, false, errors.New("invalid X send")
	}
	quote, err := r.Reply.preview()
	if err != nil {
		return nil, false, err
	}
	opts := twittermeow.SendEncryptedMessageOpts{ConversationID: r.Conversation, MessageID: r.MessageID, Text: r.Text, ReplyTo: quote}
	var data []byte
	var media *payload.MediaAttachment
	if r.Media != nil {
		data, media, err = r.Media.read(dir)
		if err != nil {
			return nil, false, err
		}
	}
	if err = client.RefreshConversationKeys(ctx, r.Conversation); err != nil {
		return nil, false, err
	}
	if media != nil {
		uploaded, err := client.UploadXChatMedia(ctx, r.Conversation, r.MessageID, data)
		if err != nil {
			return nil, false, err
		}
		if uploaded == nil || uploaded.MediaHashKey == "" {
			return nil, false, errors.New("missing media receipt")
		}
		media.MediaHashKey = &uploaded.MediaHashKey
		opts.Attachments = []*payload.MessageAttachment{{Media: media}}
	}
	if err = ctx.Err(); err != nil {
		return nil, false, err
	}
	sent, err := client.SendEncryptedMessage(ctx, opts)
	if err != nil {
		return nil, true, err
	}
	missing := errors.New("missing or mismatched X send receipt")
	if sent == nil {
		return nil, true, missing
	}
	evt, err := twittermeow.DecodeSendMessageMutationMessageEvent(sent.Data.XChatSendCreateMessageEvent.EncodedMessageEvent)
	if err != nil || evt == nil || evt.MessageId == nil || *evt.MessageId != r.MessageID || evt.CreatedAtMsec == nil ||
		(evt.ConversationId != nil && *evt.ConversationId != r.Conversation) || (evt.SenderId != nil && *evt.SenderId != self) {
		return nil, true, missing
	}
	return map[string]any{"messageId": *evt.MessageId, "timestamp": *evt.CreatedAtMsec, "sequenceId": evt.SequenceId}, false, nil
}
