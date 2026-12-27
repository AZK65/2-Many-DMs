// SPDX-License-Identifier: AGPL-3.0-or-later
package main

import (
	"context"
	"errors"
	"strconv"
	"strings"

	"go.mau.fi/mautrix-twitter/pkg/twittermeow"
	"go.mau.fi/mautrix-twitter/pkg/twittermeow/data/payload"
	"go.mau.fi/mautrix-twitter/pkg/twittermeow/data/response"
	"go.mau.fi/mautrix-twitter/pkg/twittermeow/data/types"
)

type mutationClient interface {
	GetCurrentUserID() string
	RefreshConversationKeys(context.Context, string) error
	SendEncryptedEdit(context.Context, twittermeow.SendEncryptedEditOpts) (*response.SendMessageMutationResponse, error)
	DeleteXChatMessage(context.Context, twittermeow.DeleteXChatMessageOpts) error
}

type mutationTarget struct {
	ID       string  `json:"id"`
	Sequence string  `json:"sequence"`
	Expected *string `json:"expected"`
}

var errTarget = errors.New("unverified X message")

// Inspect only a specific event using the installed XChat processor. Do not
// replace the live event handler or deliver a second copy to the inbox.
type inspectionKey struct{}
type inspection struct {
	chat, sequence string
	event          types.TwitterEvent
}

func (i *inspection) capture(event types.TwitterEvent) bool {
	switch e := event.(type) {
	case *types.Message:
		if e.ConversationID != i.chat || e.ID != i.sequence {
			return false
		}
	case *types.MessageEdit:
		if e.ConversationID != i.chat || e.ID != i.sequence {
			return false
		}
	default:
		return false
	}
	i.event = event
	return true
}

type inspectEvent func(*payload.MessageEvent) (types.TwitterEvent, error)

// The UUID in the CRM and X's decimal sequence are different identifiers.
// Require the exact outgoing event. Neither a matching text nor a position
// alone is evidence that the caller owns the target.
func verifyTarget(events []*payload.MessageEvent, chat, self string, target *mutationTarget, edit bool, inspect inspectEvent) (string, error) {
	var original *payload.MessageEvent
	for _, e := range events {
		if !matchesHistoryTarget(e, target.ID) {
			continue
		}
		if original != nil || e.SequenceId == nil || e.SenderId == nil || *e.SenderId != self ||
			e.ConversationId == nil || *e.ConversationId != chat || e.Detail == nil || e.Detail.MessageCreateEvent == nil ||
			(target.Sequence != "" && *e.SequenceId != target.Sequence) {
			return "", errTarget
		}
		original = e
	}
	if original == nil {
		return "", errTarget
	}
	seq := *original.SequenceId
	if !validSequence(seq) {
		return "", errTarget
	}
	event, err := inspect(original)
	if err != nil {
		return "", err
	}
	message, ok := event.(*types.Message)
	if !ok || message.ConversationID != chat || message.ID != seq || message.MessageData.SenderID != self ||
		(edit && (len(message.MessageData.Attachments) > 0 || message.MessageData.Attachment != nil)) {
		return "", errTarget
	}
	text := message.MessageData.Text
	for _, e := range events {
		if e.SequenceId == nil || !newer(*e.SequenceId, seq) || e.Detail == nil {
			continue
		}
		if deleted := e.Detail.MessageDeleteEvent; deleted != nil {
			for _, removed := range deleted.SequenceIds {
				if removed == seq {
					return "", errTarget
				}
			}
		}
		if e.SenderId == nil || *e.SenderId != self || e.Detail.MessageCreateEvent == nil {
			continue
		}
		// Edits are carried inside the same encrypted event type as messages.
		updated, err := inspect(e)
		if err != nil {
			return "", err
		}
		if change, ok := updated.(*types.MessageEdit); ok && change.MessageData.ID == seq {
			if change.ConversationID != chat || change.MessageData.SenderID != self {
				return "", errTarget
			}
			text = change.MessageData.Text
		}
	}
	if target.Expected == nil || strings.ReplaceAll(text, "\r\n", "\n") != strings.ReplaceAll(*target.Expected, "\r\n", "\n") {
		return "", errTarget
	}
	return seq, nil
}

func validSequence(id string) bool {
	_, err := strconv.ParseUint(id, 10, 63)
	return numericID.MatchString(id) && err == nil && id != historyMax
}

func (b *bridge) resolveTarget(ctx context.Context, r request) (string, error) {
	processor := b.client.GetXChatProcessor()
	process := func(ctx context.Context, evt *payload.MessageEvent) error {
		return processor.ProcessMessage(ctx, &payload.Message{MessageEvent: evt})
	}
	// Use one recent window, plus one exact lookup for an older known sequence.
	// These reads never advance the CRM's background history cursor.
	page := func(cursor string) ([]*payload.MessageEvent, error) {
		version := ""
		if key, err := b.keys.GetLatestConversationKey(ctx, r.Conversation); err == nil && key != nil {
			version = key.KeyVersion
		}
		data, err := b.client.GetConversationPage(ctx, historyVariables(r.Conversation, cursor, version))
		if err != nil {
			return nil, err
		}
		if data == nil || len(data.Errors) > 0 {
			return nil, errTarget
		}
		page := data.Data.GetConversationPage
		keys, err := historyEvents(r.Conversation, page.MissingConversationKeyChangeEvents)
		if err != nil {
			return nil, err
		}
		events, err := historyEvents(r.Conversation, page.EncodedMessageEvents)
		if err != nil {
			return nil, err
		}
		for _, evt := range append(keys, events...) {
			if evt.Detail != nil && evt.Detail.ConversationKeyChangeEvent != nil {
				if err := process(ctx, evt); err != nil {
					return nil, err
				}
			}
		}
		return events, nil
	}
	events, err := page("")
	if err != nil {
		return "", err
	}
	found := false
	for _, evt := range events {
		if matchesHistoryTarget(evt, r.Target.ID) {
			found = true
			break
		}
	}
	if !found && r.Target.Sequence != "" {
		n, _ := strconv.ParseUint(r.Target.Sequence, 10, 63)
		older, err := page(strconv.FormatUint(n+1, 10))
		if err != nil {
			return "", err
		}
		// Only the exact original may be added. Keep recent edits in order.
		for _, evt := range older {
			if matchesHistoryTarget(evt, r.Target.ID) {
				events = append([]*payload.MessageEvent{evt}, events...)
			}
		}
	}
	return verifyTarget(events, r.Conversation, b.client.GetCurrentUserID(), r.Target, r.Method == "edit", func(evt *payload.MessageEvent) (types.TwitterEvent, error) {
		i := &inspection{chat: r.Conversation, sequence: *evt.SequenceId}
		err := process(context.WithValue(ctx, inspectionKey{}, i), evt)
		return i.event, err
	})
}

func dispatchMutation(ctx context.Context, c mutationClient, r request, resolve func(context.Context, request) (string, error)) (any, bool, error) {
	self := c.GetCurrentUserID()
	t := r.Target
	edit := r.Method == "edit"
	if (!edit && r.Method != "delete") || !validChat(self, r.Conversation) || !nativeUUID.MatchString(r.MessageID) ||
		t == nil || t.Expected == nil || (!nativeUUID.MatchString(t.ID) && !validSequence(t.ID)) ||
		(t.Sequence != "" && !validSequence(t.Sequence)) || r.Media != nil || r.Reply != nil ||
		(edit && (strings.TrimSpace(r.Text) == "" || r.Text == *t.Expected || len([]rune(r.Text)) > 10000)) ||
		(!edit && (r.Text != "" || len(r.Mentions) > 0)) {
		return nil, false, errTarget
	}
	entities, err := mentionEntities(r.Text, r.Mentions)
	if err != nil {
		return nil, false, err
	}
	sequence, err := resolve(ctx, r)
	if err != nil {
		return nil, false, err
	}
	if !validSequence(sequence) || (t.Sequence != "" && sequence != t.Sequence) || (numericID.MatchString(t.ID) && t.ID != sequence) {
		return nil, false, errTarget
	}
	if edit {
		if err = c.RefreshConversationKeys(ctx, r.Conversation); err != nil {
			return nil, false, err
		}
	}
	if err = ctx.Err(); err != nil {
		return nil, false, err
	}
	if edit {
		sent, err := c.SendEncryptedEdit(ctx, twittermeow.SendEncryptedEditOpts{ConversationID: r.Conversation, MessageID: r.MessageID, TargetMessageSequenceID: sequence, UpdatedText: r.Text, Entities: entities})
		if err != nil {
			return nil, true, err
		}
		if _, err = sendReceipt(sent, r, self); err != nil {
			return nil, true, err
		}
	} else {
		// The library checks the DeleteMessageResponse and all GraphQL errors.
		// Never substitute a local redaction, delete-for-self or a chat deletion.
		err = c.DeleteXChatMessage(ctx, twittermeow.DeleteXChatMessageOpts{ConversationID: r.Conversation, SequenceIDs: []string{sequence}, DeleteForAll: true})
		if err != nil {
			return nil, true, err
		}
	}
	return map[string]string{"action": r.Method, "conversation": r.Conversation, "targetId": t.ID, "sequence": sequence, "messageId": r.MessageID}, false, nil
}
