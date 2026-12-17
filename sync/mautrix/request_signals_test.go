// SPDX-License-Identifier: AGPL-3.0-or-later
package main

import (
	"bytes"
	"context"
	"encoding/json"
	"github.com/rs/zerolog"
	"go.mau.fi/mautrix-twitter/pkg/twittermeow"
	"go.mau.fi/mautrix-twitter/pkg/twittermeow/cookies"
	"go.mau.fi/mautrix-twitter/pkg/twittermeow/data/payload"
	"testing"
)

func TestUpstreamRequestInstructionWakesOurFeed(t *testing.T) {
	var output bytes.Buffer
	b := &bridge{output: &output, keys: newKeys()}
	b.client = twittermeow.NewClient(cookies.NewCookies(nil), b.keys, zerolog.New(healthLog{b}).Level(zerolog.DebugLevel))
	err := b.client.GetXChatProcessor().ProcessMessage(context.Background(), &payload.Message{
		MessageInstruction: &payload.MessageInstruction{MessageRequestInfoInstruction: &payload.MessageRequestInfoInstruction{}},
	})
	if err != nil {
		t.Fatal(err)
	}
	var event map[string]any
	if err = json.Unmarshal(output.Bytes(), &event); err != nil {
		t.Fatal("upstream request signal was dropped", err)
	}
	if len(event) != 1 || event["event"] != "requests_changed" {
		t.Fatal("unexpected request signal", event)
	}
}
func TestSignalLogNeverForwardsUpstreamFields(t *testing.T) {
	var output bytes.Buffer
	b := &bridge{output: &output}
	log := zerolog.New(healthLog{b}).Level(zerolog.DebugLevel)
	log.Debug().Str("cookie", "synthetic-secret").Str("text", "private-message").Msg("unrecognized event")
	if output.Len() != 0 {
		t.Fatal("raw logs escaped")
	}
	log.Debug().Str("cookie", "synthetic-secret").Str("text", "private-message").Msg("Message request info changed, polling REST updates now")
	if output.String() != "{\"event\":\"requests_changed\"}\n" {
		t.Fatal("request signal leaked fields")
	}
}
