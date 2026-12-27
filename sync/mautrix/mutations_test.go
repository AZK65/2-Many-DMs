// SPDX-License-Identifier: AGPL-3.0-or-later
package main

import (
	"context"
	"errors"
	"testing"
	"time"

	"go.mau.fi/mautrix-twitter/pkg/twittermeow"
	"go.mau.fi/mautrix-twitter/pkg/twittermeow/data/payload"
	"go.mau.fi/mautrix-twitter/pkg/twittermeow/data/response"
	"go.mau.fi/mautrix-twitter/pkg/twittermeow/data/types"
)

const sequenceID = "9007199254740993"

type changesFixture struct {
	sendFixture
	edit   twittermeow.SendEncryptedEditOpts
	remove []twittermeow.DeleteXChatMessageOpts
}

func (f *changesFixture) SendEncryptedEdit(ctx context.Context, opts twittermeow.SendEncryptedEditOpts) (*response.SendMessageMutationResponse, error) {
	f.edit = opts
	return f.SendEncryptedMessage(ctx, twittermeow.SendEncryptedMessageOpts{ConversationID: opts.ConversationID, MessageID: opts.MessageID})
}
func (f *changesFixture) DeleteXChatMessage(_ context.Context, opts twittermeow.DeleteXChatMessageOpts) error {
	f.remove = append(f.remove, opts)
	return f.failure
}
func mutation(method string) request {
	body := "original"
	r := request{Method: method, Conversation: "100:200", MessageID: sendID, Target: &mutationTarget{ID: targetID, Sequence: sequenceID, Expected: &body}}
	if method == "edit" {
		r.Text = "😄 @alex"
		r.Mentions = []mentionSpan{{Start: 2, End: 7}}
	}
	return r
}
func verified(_ context.Context, _ request) (string, error) { return sequenceID, nil }

func TestNativeEditAndDeleteAreSingleTarget(t *testing.T) {
	for _, chat := range []string{"100:200", "g123"} {
		edit := mutation("edit")
		edit.Conversation = chat
		f := &changesFixture{}
		result, uncertain, err := dispatchMutation(t.Context(), f, edit, verified)
		if err != nil || uncertain || result == nil || f.sends != 1 || f.edit.ConversationID != chat || f.edit.TargetMessageSequenceID != sequenceID || f.edit.UpdatedText != edit.Text || f.edit.MessageID != sendID || len(f.edit.Entities) != 1 || f.edit.Entities[0].Content.Mention == nil || *f.edit.Entities[0].StartIndex != 2 {
			t.Fatalf("edit: %v", err)
		}
		remove := mutation("delete")
		remove.Conversation = chat
		result, uncertain, err = dispatchMutation(t.Context(), f, remove, verified)
		if err != nil || uncertain || result == nil || len(f.remove) != 1 || !f.remove[0].DeleteForAll || f.remove[0].ConversationID != chat || len(f.remove[0].SequenceIDs) != 1 || f.remove[0].SequenceIDs[0] != sequenceID || f.sends != 1 {
			t.Fatal("wrong deletion scope")
		}
	}
}

func TestNativeActionsNeverRetargetOrReplay(t *testing.T) {
	for _, method := range []string{"edit", "delete"} {
		for _, change := range []func(*request){
			func(r *request) { r.Conversation = "200:300" }, func(r *request) { r.Target.Sequence = "1234" },
			func(r *request) { r.Target.Expected = nil }, func(r *request) { r.Target.ID = "preview:123" },
			func(r *request) { r.Mentions = []mentionSpan{{Start: -1, End: 7}} },
		} {
			r := mutation(method)
			change(&r)
			f := &changesFixture{}
			_, uncertain, err := dispatchMutation(t.Context(), f, r, verified)
			if err == nil || uncertain || f.sends != 0 || len(f.remove) != 0 {
				t.Fatalf("unsafe %s", method)
			}
		}
		f := &changesFixture{}
		f.failureStage = "identity"
		f.failure = context.DeadlineExceeded
		_, uncertain, err := dispatchMutation(t.Context(), f, mutation(method), verified)
		if err == nil || !uncertain || f.sends+len(f.remove) != 1 {
			t.Fatal("missing receipt must stay uncertain")
		}
	}
}

func TestTargetInspectionRequiresOwnerAndLatestText(t *testing.T) {
	msgID, seq, chat, self := targetID, sequenceID, "100:200", "100"
	next, editID := "9007199254740994", sendID
	create := &payload.MessageEventDetail{MessageCreateEvent: &payload.MessageCreateEvent{}}
	original := &payload.MessageEvent{MessageId: &msgID, SequenceId: &seq, ConversationId: &chat, SenderId: &self, Detail: create}
	update := &payload.MessageEvent{MessageId: &editID, SequenceId: &next, ConversationId: &chat, SenderId: &self, Detail: create}
	deleted := &payload.MessageEvent{SequenceId: &next, ConversationId: &chat, Detail: &payload.MessageEventDetail{MessageDeleteEvent: &payload.MessageDeleteEvent{SequenceIds: []string{seq}}}}
	inspect := func(e *payload.MessageEvent) (types.TwitterEvent, error) {
		i := &inspection{chat: chat, sequence: *e.SequenceId}
		b := &bridge{}
		ctx := context.WithValue(t.Context(), inspectionKey{}, i)
		if e == original {
			b.event(ctx, &types.Message{ConversationID: chat, ID: seq, MessageData: types.MessageData{Text: "original", SenderID: self}})
		} else {
			b.event(ctx, &types.MessageEdit{ConversationID: chat, ID: next, MessageData: types.MessageData{ID: seq, Text: "updated", SenderID: self}})
		}
		return i.event, nil
	}
	for _, c := range []struct {
		events                []*payload.MessageEvent
		chat, owner, expected string
		ok                    bool
	}{
		{[]*payload.MessageEvent{original}, chat, self, "original", true},
		{[]*payload.MessageEvent{original}, "100:300", self, "original", false},
		{[]*payload.MessageEvent{original}, chat, "200", "original", false},
		{[]*payload.MessageEvent{original, original}, chat, self, "original", false},
		{[]*payload.MessageEvent{original, update}, chat, self, "original", false},
		{[]*payload.MessageEvent{original, update}, chat, self, "updated", true},
		{[]*payload.MessageEvent{original, deleted}, chat, self, "original", false},
		{[]*payload.MessageEvent{update}, chat, self, "updated", false},
	} {
		target := mutation("edit").Target
		target.Expected = &c.expected
		got, err := verifyTarget(c.events, c.chat, c.owner, target, true, inspect)
		if (err == nil) != c.ok || (c.ok && got != seq) || (!c.ok && !errors.Is(err, errTarget)) {
			t.Fatalf("incorrect verification %v", c)
		}
	}
}

func TestTaggedCaptionAndInvalidOffsets(t *testing.T) {
	dir := t.TempDir()
	r := request{Conversation: "100:200", Text: "😄 @alex, @a", MessageID: sendID, Media: stagedPhoto(t, dir), Mentions: []mentionSpan{{2, 7}, {9, 11}}}
	f := &sendFixture{}
	_, _, err := dispatchMessage(t.Context(), f, r, dir)
	if err != nil || len(f.opts.Entities) != 2 || *f.opts.Entities[0].StartIndex != 2 || *f.opts.Entities[1].EndIndex != 11 || f.opts.Entities[1].Content.Mention == nil || len(f.opts.Attachments) != 1 {
		t.Fatalf("caption: %v", err)
	}
	for _, invalid := range [][]mentionSpan{{{-1, 2}}, {{1, 7}}, {{2, 7}, {2, 7}}, {{9, 12}}, {{7, 7}}} {
		r.Mentions = invalid
		if _, uncertain, err := dispatchMessage(t.Context(), f, r, dir); err == nil || uncertain || f.uploads != 1 || f.sends != 1 {
			t.Fatalf("accepted invalid spans %v", invalid)
		}
	}
}

func TestRemoteChangesReferToOriginalSequence(t *testing.T) {
	for _, test := range []struct {
		method string
		event  types.TwitterEvent
	}{
		{"message_edit", &types.MessageEdit{ID: "200", Time: "1790000001000", ConversationID: "1:2", MessageData: types.MessageData{ID: "99", Text: "Updated", SenderID: "2"}}},
		{"message_delete", &types.MessageDelete{ID: "201", Time: "1790000002000", ConversationID: "1:2", Messages: []types.MessagesDeleted{{MessageID: "99"}}}},
	} {
		output := eventWriter{make(chan map[string]any, 1)}
		b := &bridge{output: output}
		result := make(chan bool, 1)
		go func() { result <- b.event(t.Context(), test.event) }()
		select {
		case e := <-output.emitted:
			if e["event"] != test.method || e["sequence"] != "99" || e["conversationId"] != "1:2" {
				t.Fatal("lost remote mutation identity")
			}
			ack, _ := b.acknowledgements.Load(e["eventId"])
			ack.(chan bool) <- true
			if !<-result {
				t.Fatal("missing ack")
			}
		case <-time.After(time.Second):
			t.Fatal("missing event")
		}
	}
}
