// SPDX-License-Identifier: AGPL-3.0-or-later
package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"errors"
	"image"
	"image/gif"
	"image/png"
	"os"
	"path/filepath"
	"testing"

	"go.mau.fi/mautrix-twitter/pkg/twittermeow"
	"go.mau.fi/mautrix-twitter/pkg/twittermeow/crypto"
	"go.mau.fi/mautrix-twitter/pkg/twittermeow/data/payload"
	"go.mau.fi/mautrix-twitter/pkg/twittermeow/data/response"
)

const sendID = "f9086617-2933-470c-9a48-e764e7e90503"
const targetID = "7e4b0301-e057-4646-a608-7596e2d62bdc"

type sendFixture struct {
	acceptFixture
	failureStage string
	uploads      int
	sends        int
	opts         twittermeow.SendEncryptedMessageOpts
}

func (s *sendFixture) UploadXChatMedia(_ context.Context, chat, id string, content []byte) (*twittermeow.XChatMediaUploadResult, error) {
	s.uploads++
	if s.failureStage == "upload" || chat != s.refreshed || id != sendID || len(content) == 0 {
		return nil, errors.New("upload failed")
	}
	return &twittermeow.XChatMediaUploadResult{MediaHashKey: "synthetic-hash"}, nil
}
func (s *sendFixture) SendEncryptedMessage(_ context.Context, opts twittermeow.SendEncryptedMessageOpts) (*response.SendMessageMutationResponse, error) {
	s.sends++
	s.opts = opts
	if s.failureStage == "send" {
		return nil, context.DeadlineExceeded
	}
	chat, id, ts, seq, sender := opts.ConversationID, opts.MessageID, "1790000000000", "9007199254740993", "100"
	switch s.failureStage {
	case "identity":
		id = targetID
	case "thread":
		chat = "100:999"
	case "author":
		sender = "999"
	}
	raw, err := payload.Encode(&payload.MessageEvent{MessageId: &id, ConversationId: &chat, CreatedAtMsec: &ts, SequenceId: &seq, SenderId: &sender, Detail: &payload.MessageEventDetail{MessageCreateEvent: &payload.MessageCreateEvent{}}})
	if err != nil {
		return nil, err
	}
	r := &response.SendMessageMutationResponse{}
	r.Data.XChatSendCreateMessageEvent.EncodedMessageEvent = base64.StdEncoding.EncodeToString(raw)
	return r, nil
}
func stagedPhoto(t *testing.T, dir string) *outgoingMedia {
	t.Helper()
	var pngBytes bytes.Buffer
	if err := png.Encode(&pngBytes, image.NewRGBA(image.Rect(0, 0, 8, 6))); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "upload.png"), pngBytes.Bytes(), 0600); err != nil {
		t.Fatal(err)
	}
	return &outgoingMedia{File: "upload.png", Name: "photo.png", Type: "image"}
}
func TestEncryptedUploadAndQuoteShareOneMutation(t *testing.T) {
	dir := t.TempDir()
	for _, chat := range []string{"100:200", "g987"} {
		f := &sendFixture{}
		r := request{Conversation: chat, MessageID: sendID, Text: "caption", Media: stagedPhoto(t, dir),
			Reply: &outgoingReply{ID: targetID, Sequence: "9007199254740991", Text: "source", Sender: "200", Name: "Example"}}
		_, uncertain, err := dispatchMessage(t.Context(), f, r, dir)
		if err != nil || uncertain || f.uploads != 1 || f.sends != 1 || f.opts.Text != "caption" || f.opts.MessageID != sendID || f.opts.ConversationID != chat {
			t.Fatal("wrong dispatch", err)
		}
		media := f.opts.Attachments[0].Media
		if *media.MediaHashKey != "synthetic-hash" || *media.Type != int32(payload.MediaTypeImage) || *media.Dimensions.Width != 8 || *media.Dimensions.Height != 6 || *media.Filename != "photo.png" {
			t.Fatal("attachment metadata lost")
		}
		q := f.opts.ReplyTo
		if *q.ReplyingToMessageId != targetID || *q.ReplyingToMessageSequenceId != r.Reply.Sequence || *q.SenderId != 200 || *q.MessageText != "source" {
			t.Fatal("wrong quote")
		}
	}
}
func TestNativeAnimatedAndVideoAttachmentsWithoutCaptions(t *testing.T) {
	dir := t.TempDir()
	var data bytes.Buffer
	if err := gif.Encode(&data, image.NewRGBA(image.Rect(0, 0, 3, 5)), nil); err != nil {
		t.Fatal(err)
	}
	for _, sample := range []struct {
		category string
		data     []byte
		expected payload.MediaType
	}{
		{"image", data.Bytes(), payload.MediaTypeGif},
		{"video", []byte("\x00\x00\x00\x18ftypmp42\x00\x00\x00\x00mp42isom"), payload.MediaTypeVideo},
	} {
		if err := os.WriteFile(filepath.Join(dir, "upload"), sample.data, 0600); err != nil {
			t.Fatal(err)
		}
		f := &sendFixture{}
		_, uncertain, err := dispatchMessage(t.Context(), f, request{Conversation: "100:200", MessageID: sendID, Media: &outgoingMedia{File: "upload", Name: "file", Type: sample.category}}, dir)
		if err != nil || uncertain || f.sends != 1 || *f.opts.Attachments[0].Media.Type != int32(sample.expected) {
			t.Fatal("media-only dispatch failed", err)
		}
	}
}
func TestInvalidUploadOrQuoteCannotSendCaption(t *testing.T) {
	dir := t.TempDir()
	good := stagedPhoto(t, dir)
	if err := os.Symlink(good.File, filepath.Join(dir, "link")); err != nil {
		t.Skip("symlinks unavailable")
	}
	if err := os.WriteFile(filepath.Join(dir, "bad"), []byte("not an image"), 0600); err != nil {
		t.Fatal(err)
	}
	for _, r := range []request{
		{Media: &outgoingMedia{File: "../upload.png", Name: "photo", Type: "image"}},
		{Media: &outgoingMedia{File: "link", Name: "photo", Type: "image"}},
		{Media: &outgoingMedia{File: "bad", Name: "photo", Type: "image"}},
		{Media: good, Reply: &outgoingReply{ID: "preview:fake"}},
		{Reply: &outgoingReply{ID: targetID, Sequence: "wrong"}},
	} {
		r.Conversation, r.Text, r.MessageID = "100:200", "caption", sendID
		f := &sendFixture{}
		if _, uncertain, err := dispatchMessage(t.Context(), f, r, dir); err == nil || uncertain || f.sends != 0 || f.uploads != 0 {
			t.Fatal("unsafe dispatch")
		}
	}
}
func TestUploadFailureIsDefiniteAndUnmatchedReceiptsAreUncertain(t *testing.T) {
	dir := t.TempDir()
	for _, stage := range []string{"upload", "send", "identity", "thread", "author"} {
		f := &sendFixture{failureStage: stage}
		_, uncertain, err := dispatchMessage(t.Context(), f, request{Conversation: "100:200", MessageID: sendID, Media: stagedPhoto(t, dir)}, dir)
		if err == nil || uncertain != (stage != "upload") || f.sends > 1 || (f.sends == 1) != uncertain {
			t.Fatalf("wrong boundary for %s", stage)
		}
	}
}
func TestGroupRequestsRequireMembershipAndAlreadyAcceptedRequiresTrust(t *testing.T) {
	for _, tc := range []struct {
		chat                   string
		member, trusted, allow bool
	}{
		{"g123", true, true, true}, {"g123", false, true, false}, {"g123", true, false, false}, {"100:200", true, true, true}, {"100:200", true, false, false},
	} {
		seq := "555"
		raw, err := payload.Encode(&payload.MessageEvent{SequenceId: &seq, ConversationId: &tc.chat, IsTrusted: &tc.trusted})
		if err != nil {
			t.Fatal(err)
		}
		detail := response.XChatConversationDetail{ConversationID: tc.chat}
		if tc.member {
			detail.GroupMembersResults = []response.XChatUserResult{{RestID: "100"}}
		}
		data := &response.GetInboxPageConversationDataResponse{}
		data.Data.GetInboxPageConversationData.Items = []response.XChatInboxItem{{ConversationDetail: detail, LatestMessageEvents: []string{base64.StdEncoding.EncodeToString(raw)}}}
		f := &acceptFixture{failure: twittermeow.ErrConversationDoesntExist, evidence: data}
		keys := newKeys()
		if err := keys.PutConversationKey(t.Context(), &crypto.ConversationKey{ConversationID: tc.chat, KeyVersion: "7", Key: make([]byte, 32)}); err != nil {
			t.Fatal(err)
		}
		ok, err := prepareRequest(t.Context(), f, keys, tc.chat)
		if ok != tc.allow || (!tc.member && f.accepted != "") || (tc.chat == "g123" && tc.member && f.accepted != "123") {
			t.Fatalf("unsafe group or request handling %v %v", tc, err)
		}
	}
}
