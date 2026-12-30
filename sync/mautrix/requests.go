// SPDX-License-Identifier: AGPL-3.0-or-later
package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"

	"go.mau.fi/mautrix-twitter/pkg/twittermeow"
	"go.mau.fi/mautrix-twitter/pkg/twittermeow/crypto"
	"go.mau.fi/mautrix-twitter/pkg/twittermeow/data/payload"
	"go.mau.fi/mautrix-twitter/pkg/twittermeow/data/response"
	"go.mau.fi/mautrix-twitter/pkg/twittermeow/data/types"
)

var directRequestID = regexp.MustCompile(`^[1-9][0-9]*:[1-9][0-9]*$`)
var groupRequestID = regexp.MustCompile(`^g[1-9][0-9]{0,19}$`)

type requestAcceptor interface {
	GetCurrentUserID() string
	AcceptConversation(context.Context, string) error
	RefreshConversationKeys(context.Context, string) error
	GetConversationData(context.Context, *payload.GetInboxPageConversationDataQueryVariables) (*response.GetInboxPageConversationDataResponse, error)
}

func requestEvidence(ctx context.Context, client requestAcceptor, conversation string) (response.XChatInboxItem, error) {
	data, err := client.GetConversationData(ctx, payload.NewInboxPageConversationDataQueryVariables(conversation, true))
	if err != nil {
		return response.XChatInboxItem{}, err
	}
	if data == nil || len(data.Errors) != 0 {
		return response.XChatInboxItem{}, response.ErrConversationDataMissing
	}
	item, err := data.Item(conversation)
	if err != nil || item.ConversationUnavailable || item.ConversationDetail.ConversationID != conversation {
		return response.XChatInboxItem{}, response.ErrConversationDataMissing
	}
	return item, nil
}

func groupMember(detail response.XChatConversationDetail, self string) bool {
	hasSelf := func(users []response.XChatUserResult) bool {
		for _, user := range users {
			if user.RestID == self || (user.Result != nil && user.Result.RestID == self) {
				return true
			}
		}
		return false
	}
	return self != "" && !hasSelf(detail.GroupRemovedUsers) &&
		(hasSelf(detail.GroupMembersResults) || hasSelf(detail.ParticipantsResults) || hasSelf(detail.GroupAdminsResults))
}

// A 279 can mean already accepted or missing. Require affirmative trust
// from the latest tagged event for this exact conversation before sending.
func alreadyTrusted(item response.XChatInboxItem, conversation string) bool {
	encoded := append([]string{}, item.LatestMessageEvents...)
	encoded = append(encoded, item.EncodedMessageEvents...)
	encoded = append(encoded, item.LatestConversationKeyChangeEvents...)
	if item.LatestNotifiableMessageCreateEvent != "" {
		encoded = append(encoded, item.LatestNotifiableMessageCreateEvent)
	}
	events, err := historyEvents(conversation, encoded)
	if err != nil {
		return false
	}
	for i := len(events) - 1; i >= 0; i-- {
		if trusted := events[i].IsTrusted; trusted != nil {
			return *trusted
		}
	}
	return false
}

// This RPC never takes a message body or dispatches a DM.
// Select a transport before accepting a request or handing over any content.
// A pending request may not expose keys until X opens its own composer.
// A general chat may simply be cold after restart, so refresh it once.
func canSendDirect(ctx context.Context, client requestAcceptor, keys *memoryKeys, conversation string, pending bool) (bool, error) {
	left, right, _ := strings.Cut(conversation, ":")
	if !directRequestID.MatchString(conversation) || left == right || !validChat(client.GetCurrentUserID(), conversation) {
		return false, errors.New("invalid direct chat identity")
	}
	key, err := keys.GetLatestConversationKey(ctx, conversation)
	if errors.Is(err, crypto.ErrKeyNotFound) && !pending {
		if err = client.RefreshConversationKeys(ctx, conversation); err != nil {
			return false, err
		}
		key, err = keys.GetLatestConversationKey(ctx, conversation)
	}
	if errors.Is(err, crypto.ErrKeyNotFound) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	if key == nil || key.ConversationID != conversation || len(key.Key) != 32 || key.KeyVersion == "" {
		return false, errors.New("invalid conversation key metadata")
	}
	return true, nil
}

func prepareRequest(ctx context.Context, client requestAcceptor, keys *memoryKeys, conversation string) (bool, error) {
	left, right, _ := strings.Cut(conversation, ":")
	self := client.GetCurrentUserID()
	restID := left + "-" + right
	group := groupRequestID.MatchString(conversation)
	if group {
		item, err := requestEvidence(ctx, client, conversation)
		if err != nil {
			return false, err
		}
		if !groupMember(item.ConversationDetail, self) {
			return false, errors.New("unverified group request")
		}
		restID = conversation[1:]
	} else if !directRequestID.MatchString(conversation) || left == right || (self != left && self != right) {
		return false, errors.New("invalid direct request identity")
	}
	// The upstream accept operation takes a REST ID. Encrypted sends and
	// key refreshes continue to use the original XChat conversation ID.
	err := client.AcceptConversation(ctx, restID)
	if errors.Is(err, twittermeow.ErrConversationDoesntExist) {
		item, checkErr := requestEvidence(ctx, client, conversation)
		if errors.Is(checkErr, response.ErrConversationDataMissing) {
			return false, nil
		}
		if checkErr != nil {
			return false, checkErr
		}
		if (group && !groupMember(item.ConversationDetail, self)) || !alreadyTrusted(item, conversation) {
			return false, nil
		}
	} else if err != nil {
		return false, err
	}
	// The normal send RPC always refreshes keys. Only probe here if the
	// request feed didn't already supply one. Never downgrade encryption.
	if _, err = keys.GetLatestConversationKey(ctx, conversation); err != nil {
		if err = client.RefreshConversationKeys(ctx, conversation); err != nil {
			if errors.Is(err, response.ErrConversationDataMissing) {
				return false, nil
			}
			return false, err
		}
	}
	key, err := keys.GetLatestConversationKey(ctx, conversation)
	return err == nil && key != nil && len(key.Key) == 32 && key.KeyVersion != "", nil
}

type requestCursor struct {
	Typename   string `json:"__typename,omitempty"`
	ID         string `json:"cursor_id,omitempty"`
	Descending *bool  `json:"descending,omitempty"`
	Finished   bool   `json:"pull_finished,omitempty"`
}
type requestItem struct {
	Conversation string   `json:"conversation_id"`
	Keys         []string `json:"encoded_conversation_key_change_events"`
	Latest       string   `json:"encoded_message_create_event"`
	Events       []string `json:"latest_message_events"`
}
type requestPage struct {
	Cursor requestCursor `json:"cursor"`
	Items  []requestItem `json:"message_request_items"`
	Total  int           `json:"total_count"`
}

// XChat requests are a separate GraphQL feed. Legacy /1.1/dm requests do not
// cover this inbox. Reading this feed never accepts or marks a request read.
func (b *bridge) readRequestPage(ctx context.Context, cursor string) (*requestPage, error) {
	continuation := requestCursor{}
	if cursor != "" {
		if err := json.Unmarshal([]byte(cursor), &continuation); err != nil || continuation.ID == "" {
			return nil, errors.New("invalid request cursor")
		}
	}
	variables, err := json.Marshal(map[string]any{"cursor": continuation, "inbox_type": nil, "query_settings": nil})
	if err != nil {
		return nil, err
	}
	address := "https://api.x.com/graphql/9ZPeVUiUU2_iLiGecVDydg/GetMessageRequestsPageQuery?variables=" + url.QueryEscape(string(variables))
	headers := b.client.GetBaseHeaders()
	headers.Set("cookie", b.client.GetCookieString())
	headers.Set("authorization", twittermeow.BearerToken)
	headers.Set("x-csrf-token", b.client.GetCookies()["ct0"])
	headers.Set("x-twitter-auth-type", "OAuth2Session")
	headers.Set("x-twitter-active-user", "yes")
	headers.Set("x-twitter-client-language", "en")
	headers.Set("origin", "https://x.com")
	headers.Set("accept", "*/*")
	session := b.client.GetSession()
	headers.Set("x-client-uuid", session.ClientUUID)
	transaction, err := crypto.SignTransaction(session.AnimationToken, session.VerificationToken, address, http.MethodGet)
	if err != nil {
		return nil, err
	}
	headers.Set("x-client-transaction-id", transaction)
	_, body, err := b.client.MakeRequest(ctx, address, http.MethodGet, headers, nil, types.ContentTypeNone)
	if err != nil {
		return nil, err
	}
	return decodeRequestPage(body)
}
func decodeRequestPage(body []byte) (*requestPage, error) {
	var result struct {
		Data struct {
			Page *requestPage `json:"get_message_requests_page"`
		} `json:"data"`
		Errors []json.RawMessage `json:"errors"`
	}
	if err := json.Unmarshal(body, &result); err != nil {
		return nil, fmt.Errorf("invalid request inbox: %w", err)
	}
	if len(result.Errors) > 0 || result.Data.Page == nil {
		return nil, errors.New("request inbox rejected")
	}
	p := result.Data.Page
	if p.Items == nil || (p.Cursor.ID == "" && !p.Cursor.Finished && p.Cursor.Typename != "XChatGetMessageRequestsPageEndCursor") {
		return nil, errors.New("request inbox coverage unknown")
	}
	return p, nil
}
func requestEvents(item requestItem) ([]*payload.MessageEvent, error) {
	if item.Conversation == "" {
		return nil, errors.New("request identity missing")
	}
	encoded := append(append([]string{}, item.Keys...), item.Events...)
	if item.Latest != "" {
		encoded = append(encoded, item.Latest)
	}
	events, err := historyEvents(item.Conversation, encoded)
	if err != nil {
		return nil, err
	}
	seen := map[string]bool{}
	result := make([]*payload.MessageEvent, 0, len(events))
	for _, evt := range events {
		if seen[*evt.SequenceId] {
			continue
		}
		seen[*evt.SequenceId] = true
		// This route is authoritative for pending requests, including old events
		// whose wire representation omitted the trust field.
		trusted := false
		evt.IsTrusted = &trusted
		result = append(result, evt)
	}
	return result, nil
}
func (b *bridge) requestInbox(ctx context.Context, r request) (any, error) {
	page, err := b.readRequestPage(ctx, r.Cursor)
	if err != nil {
		return nil, err
	}
	decoded := make([][]*payload.MessageEvent, len(page.Items))
	ids := map[string]bool{}
	for i, item := range page.Items {
		decoded[i], err = requestEvents(item)
		if err != nil {
			return nil, err
		}
		if strings.Contains(item.Conversation, ":") {
			for _, id := range strings.Split(item.Conversation, ":") {
				ids[id] = true
			}
		}
		for _, evt := range decoded[i] {
			if evt.SenderId != nil {
				ids[*evt.SenderId] = true
			}
		}
	}
	profiles := map[string]response.XChatUserResult{}
	userIDs := make([]string, 0, len(ids))
	for id := range ids {
		userIDs = append(userIDs, id)
	}
	if len(userIDs) > 0 {
		// Missing/deactivated profiles must not discard verified request content.
		if users, e := b.client.GetUsersByIdsForXChat(ctx, payload.NewGetUsersByIdsForXChatVariables(userIDs)); e == nil {
			for _, u := range users.Data.GetMemberResults.Results {
				if u.MemberResults != nil {
					profiles[u.ID] = *u.MemberResults
				}
			}
		}
	}
	processor := b.client.GetXChatProcessor()
	historyCtx := context.WithValue(ctx, historicalKey{}, r.Historical)
	latest := []map[string]any{}
	encryptedDirect := 0
	for i, item := range page.Items {
		var timestamp int64
		for _, evt := range decoded[i] {
			if evt.CreatedAtMsec != nil && evt.Detail != nil && evt.Detail.MessageCreateEvent != nil {
				value, _ := strconv.ParseInt(*evt.CreatedAtMsec, 10, 64)
				if value > timestamp {
					timestamp = value
				}
			}
		}
		if timestamp > 0 {
			latest = append(latest, map[string]any{"conversation": item.Conversation, "timestamp": timestamp})
		}
		detail := response.XChatConversationDetail{ConversationID: item.Conversation}
		members := map[string]bool{}
		if strings.Contains(item.Conversation, ":") {
			for _, id := range strings.Split(item.Conversation, ":") {
				members[id] = true
			}
		}
		for _, evt := range decoded[i] {
			if evt.SenderId != nil {
				members[*evt.SenderId] = true
			}
		}
		for id := range members {
			if profile, ok := profiles[id]; ok {
				detail.ParticipantsResults = append(detail.ParticipantsResults, profile)
			}
		}
		b.emit(map[string]any{"event": "conversation", "conversation": detail})
		for _, keysFirst := range []bool{true, false} {
			for _, evt := range decoded[i] {
				isKey := evt.Detail != nil && evt.Detail.ConversationKeyChangeEvent != nil
				if isKey != keysFirst {
					continue
				}
				if err = processor.ProcessMessage(historyCtx, &payload.Message{MessageEvent: evt}); err != nil {
					return nil, err
				}
			}
		}
		if directRequestID.MatchString(item.Conversation) {
			if _, e := b.keys.GetLatestConversationKey(ctx, item.Conversation); e == nil {
				encryptedDirect++
			}
		}
	}
	next := ""
	if page.Cursor.ID != "" {
		raw, _ := json.Marshal(requestCursor{ID: page.Cursor.ID, Descending: page.Cursor.Descending})
		next = string(raw)
	}
	return map[string]any{"cursor": next, "hasMore": next != "", "count": len(page.Items), "total": page.Total, "latest": latest, "encryptedDirect": encryptedDirect}, nil
}
