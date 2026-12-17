// SPDX-License-Identifier: AGPL-3.0-or-later
package main

import (
	"encoding/base64"
	"go.mau.fi/mautrix-twitter/pkg/twittermeow/data/payload"
	"testing"
)

func TestRequestPageRejectsUnknownCoverage(t *testing.T) {
	for _, body := range []string{`{}`, `{"errors":[{"message":"failed"}]}`, `{"data":{"get_message_requests_page":{"message_request_items":[]}}}`} {
		if _, err := decodeRequestPage([]byte(body)); err == nil {
			t.Fatal("unverified request response accepted")
		}
	}
	for _, cursor := range []string{`{"cursor_id":"next"}`, `{"__typename":"XChatGetMessageRequestsPageEndCursor","pull_finished":true}`} {
		if _, err := decodeRequestPage([]byte(`{"data":{"get_message_requests_page":{"message_request_items":[],"cursor":` + cursor + `}}}`)); err != nil {
			t.Fatal(err)
		}
	}
}
func TestRequestEventsPreserveIdentityAndDeduplicateLatest(t *testing.T) {
	encode := func(seq, chat string) string {
		e := payload.MessageEvent{SequenceId: &seq, ConversationId: &chat}
		raw, err := payload.Encode(&e)
		if err != nil {
			t.Fatal(err)
		}
		return base64.StdEncoding.EncodeToString(raw)
	}
	latest := encode("20", "1:2")
	events, err := requestEvents(requestItem{Conversation: "1:2", Latest: latest, Events: []string{latest, encode("10", "1:2")}})
	if err != nil || len(events) != 2 || *events[0].SequenceId != "10" {
		t.Fatal("request order/deduplication failed", err)
	}
	for _, e := range events {
		if e.IsTrusted == nil || *e.IsTrusted {
			t.Fatal("request was classified as general")
		}
	}
	if _, err = requestEvents(requestItem{Conversation: "1:2", Latest: encode("30", "3:4")}); err == nil {
		t.Fatal("cross-chat event accepted")
	}
	if _, err = requestEvents(requestItem{Conversation: "1:2", Latest: "invalid"}); err == nil {
		t.Fatal("corrupt message accepted")
	}
}
