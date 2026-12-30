// SPDX-License-Identifier: AGPL-3.0-or-later
package main

import (
	"context"
	"encoding/base64"
	"errors"
	"testing"

	"go.mau.fi/mautrix-twitter/pkg/twittermeow"
	"go.mau.fi/mautrix-twitter/pkg/twittermeow/crypto"
	"go.mau.fi/mautrix-twitter/pkg/twittermeow/data/payload"
	"go.mau.fi/mautrix-twitter/pkg/twittermeow/data/response"
)

type acceptFixture struct {
	accepted, refreshed string
	refreshFailure      error
	failure             error
	evidence            *response.GetInboxPageConversationDataResponse
}

func (f *acceptFixture) GetConversationData(context.Context, *payload.GetInboxPageConversationDataQueryVariables) (*response.GetInboxPageConversationDataResponse, error) {
	return f.evidence, nil
}
func (f *acceptFixture) GetCurrentUserID() string { return "100" }
func (f *acceptFixture) AcceptConversation(_ context.Context, id string) error {
	f.accepted = id
	return f.failure
}
func (f *acceptFixture) RefreshConversationKeys(_ context.Context, id string) error {
	f.refreshed = id
	return f.refreshFailure
}

func TestPrepareRequestRejectsOtherAccountsAndUnverifiedGroupsBeforeAccept(t *testing.T) {
	for _, id := range []string{"", "200:300", "100:100", "100:20/0", "100:200:300", "g100", "100-200"} {
		f := &acceptFixture{}
		if ok, err := prepareRequest(t.Context(), f, newKeys(), id); ok || err == nil || f.accepted != "" {
			t.Fatalf("unsafe acceptance for %q", id)
		}
	}
}

func TestPrepareRequestUsesExactPeerAndRequiresEncryption(t *testing.T) {
	ctx, keys := t.Context(), newKeys()
	if err := keys.PutConversationKey(ctx, &crypto.ConversationKey{ConversationID: "200:100", KeyVersion: "7", Key: make([]byte, 32)}); err != nil {
		t.Fatal(err)
	}
	f := &acceptFixture{}
	if ok, err := prepareRequest(ctx, f, keys, "200:100"); !ok || err != nil || f.accepted != "200-100" || f.refreshed != "" {
		t.Fatal("existing conversation should use direct acceptance", err)
	}
	if ok, err := prepareRequest(ctx, f, keys, "100:300"); ok || err != nil || f.accepted != "100-300" || f.refreshed != "100:300" {
		t.Fatal("missing keys must prevent dispatch", err)
	}
}

func TestRequestAcceptanceFailureNeverProvesTrust(t *testing.T) {
	for _, failure := range []error{twittermeow.ErrConversationDoesntExist, errors.New("HTTP 429"), context.DeadlineExceeded} {
		f := &acceptFixture{failure: failure}
		ok, err := prepareRequest(t.Context(), f, newKeys(), "100:200")
		if ok || f.refreshed != "" || (err == nil) != errors.Is(failure, twittermeow.ErrConversationDoesntExist) {
			t.Fatalf("unexpected fallback for %v, err %v", failure, err)
		}
	}
}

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

func TestDirectRouteIsReadOnlyAndAccountScoped(t *testing.T) {
	ctx, keys := t.Context(), newKeys()
	f := &acceptFixture{}
	for _, id := range []string{"", "200:300", "100:100", "100:20/0", "g100", "100-200"} {
		if ok, err := canSendDirect(ctx, f, keys, id, false); ok || err == nil {
			t.Fatal("invalid chat passed")
		}
	}
	if ok, err := canSendDirect(ctx, f, keys, "100:200", true); ok || err != nil || f.refreshed != "" || f.accepted != "" {
		t.Fatal("request must leave acceptance to X", err)
	}
	if ok, err := canSendDirect(ctx, f, keys, "100:200", false); ok || err != nil || f.refreshed != "100:200" || f.accepted != "" {
		t.Fatal("general chat must check for a cold key", err)
	}
	f.refreshFailure = context.DeadlineExceeded
	if ok, err := canSendDirect(ctx, f, keys, "100:200", false); ok || !errors.Is(err, f.refreshFailure) {
		t.Fatal("refresh failures must not select a transport")
	}
	if err := keys.PutConversationKey(ctx, &crypto.ConversationKey{ConversationID: "100:200", KeyVersion: "1", Key: make([]byte, 32)}); err != nil {
		t.Fatal(err)
	}
	for _, pending := range []bool{true, false} {
		if ok, err := canSendDirect(ctx, f, keys, "100:200", pending); !ok || err != nil || f.accepted != "" {
			t.Fatal("keyed chats must remain native", err)
		}
	}
}
