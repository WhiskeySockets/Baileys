// Drives whatsmeow's real SQL store and encryption code over JSON lines, so the
// interop test can let both libraries work on one database without a server.
//
// Every request is one JSON object on stdin, every answer one on stdout.
package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"time"

	_ "github.com/lib/pq"
	_ "github.com/mattn/go-sqlite3"
	"go.mau.fi/libsignal/ecc"
	"go.mau.fi/libsignal/groups"
	"go.mau.fi/libsignal/keys/identity"
	"go.mau.fi/libsignal/keys/prekey"
	"go.mau.fi/libsignal/protocol"
	"go.mau.fi/libsignal/util/optional"
	"google.golang.org/protobuf/proto"

	"go.mau.fi/whatsmeow"
	"go.mau.fi/whatsmeow/appstate"
	waBinary "go.mau.fi/whatsmeow/binary"
	"go.mau.fi/whatsmeow/proto/waAdv"
	"go.mau.fi/whatsmeow/proto/waServerSync"
	"go.mau.fi/whatsmeow/store"
	"go.mau.fi/whatsmeow/store/sqlstore"
	"go.mau.fi/whatsmeow/types"
	waLog "go.mau.fi/whatsmeow/util/log"
)

type bundle struct {
	RegistrationID uint32 `json:"registrationId"`
	Identity       []byte `json:"identity"`
	SignedID       uint32 `json:"signedId"`
	SignedKey      []byte `json:"signedKey"`
	Signature      []byte `json:"signature"`
	PreKeyID       uint32 `json:"preKeyId"`
	PreKey         []byte `json:"preKey"`
}

type request struct {
	ID       int      `json:"id"`
	Op       string   `json:"op"`
	Dialect  string   `json:"dialect"`
	Address  string   `json:"address"`
	Buffer   bool     `json:"buffer"`
	Device   string   `json:"device"`
	LID      string   `json:"lid"`
	PN       string   `json:"pn"`
	To       string   `json:"to"`
	Chat     string   `json:"chat"`
	Message  string   `json:"message"`
	Name     string   `json:"name"`
	Type     string   `json:"type"`
	Data     []byte   `json:"data"`
	Extra    []byte   `json:"extra"`
	Patches  [][]byte `json:"patches"`
	Bundle   *bundle  `json:"bundle"`
	Count    uint32   `json:"count"`
	Number   int64    `json:"number"`
	Sender   int64    `json:"sender"`
	Uploaded bool     `json:"uploaded"`
}

type result map[string]any

type server struct {
	container *sqlstore.Container
	clients   map[string]*whatsmeow.Client
	buffer    bool
	log       waLog.Logger
}

func parse(jid string) types.JID {
	parsed, err := types.ParseJID(jid)
	if err != nil {
		panic(err)
	}
	return parsed
}

func must[T any](value T, err error) T {
	if err != nil {
		panic(err)
	}
	return value
}

func check(err error) {
	if err != nil {
		panic(err)
	}
}

func (s *server) attach(device *store.Device) *whatsmeow.Client {
	client := whatsmeow.NewClient(device, s.log)
	client.EnableDecryptedEventBuffer = s.buffer
	s.clients[device.ID.String()] = client
	return client
}

func (s *server) client(ctx context.Context, jid string) *whatsmeow.Client {
	if client, ok := s.clients[jid]; ok {
		return client
	}
	device := must(s.container.GetDevice(ctx, parse(jid)))
	if device == nil {
		panic(errors.New("no such device"))
	}
	return s.attach(device)
}

func describe(device *store.Device) result {
	return result{
		"jid":            device.ID.String(),
		"lid":            device.LID.String(),
		"registrationId": device.RegistrationID,
		"noise":          device.NoiseKey.Priv[:],
		"identity":       device.IdentityKey.Priv[:],
		"identityPublic": device.IdentityKey.Pub[:],
		"signedPreKey":   device.SignedPreKey.Priv[:],
		"signedPreKeyId": device.SignedPreKey.KeyID,
		"signature":      device.SignedPreKey.Signature[:],
		"advSecret":      device.AdvSecretKey,
		"details":        device.Account.Details,
		"accountSig":     device.Account.AccountSignature,
		"accountSigKey":  device.Account.AccountSignatureKey,
		"deviceSig":      device.Account.DeviceSignature,
		"platform":       device.Platform,
		"pushName":       device.PushName,
		"businessName":   device.BusinessName,
	}
}

func (s *server) run(ctx context.Context, req *request) (res result, err error) {
	defer func() {
		if caught := recover(); caught != nil {
			err = fmt.Errorf("%v", caught)
		}
	}()
	res = result{}

	switch req.Op {
	case "open":
		s.buffer = req.Buffer
		s.container = must(sqlstore.New(ctx, req.Dialect, req.Address, s.log))
		return
	case "close":
		s.clients = map[string]*whatsmeow.Client{}
		return res, s.container.Close()
	case "devices":
		jids := []string{}
		for _, device := range must(s.container.GetAllDevices(ctx)) {
			jids = append(jids, device.ID.String())
		}
		res["jids"] = jids
		return
	case "create":
		device := s.container.NewDevice()
		jid := parse(req.Device)
		device.ID = &jid
		device.LID = parse(req.LID)
		device.Account = &waAdv.ADVSignedDeviceIdentity{
			Details:             req.Data,
			AccountSignatureKey: req.Extra[:32],
			AccountSignature:    req.Extra[32:96],
			DeviceSignature:     req.Extra[96:160],
		}
		device.Platform = "smba"
		device.PushName = req.Name
		device.BusinessName = "Synthetic Business"
		check(device.Save(ctx))
		s.attach(device)
		return describe(device), nil
	case "put-lid":
		return res, s.container.LIDMap.PutLIDMapping(ctx, parse(req.LID), parse(req.PN))
	case "get-lid":
		res["lid"] = must(s.container.LIDMap.GetLIDForPN(ctx, parse(req.PN))).String()
		return
	}

	client := s.client(ctx, req.Device)
	device := client.Store
	internals := client.DangerousInternals()
	serializer := store.SignalProtobufSerializer

	switch req.Op {
	case "device":
		return describe(device), nil
	case "save":
		device.PushName = req.Name
		return res, device.Save(ctx)
	case "delete":
		check(device.Delete(ctx))
		delete(s.clients, req.Device)
	case "prekeys":
		preKeys := must(device.PreKeys.GetOrGenPreKeys(ctx, req.Count))
		ids := make([]uint32, len(preKeys))
		for i, key := range preKeys {
			ids[i] = key.KeyID
		}
		if req.Uploaded {
			check(device.PreKeys.MarkPreKeysAsUploaded(ctx, ids[len(ids)-1]))
		}
		res["ids"] = ids
		res["uploaded"] = must(device.PreKeys.UploadedPreKeyCount(ctx))
	case "bundle":
		key := must(device.PreKeys.GetPreKey(ctx, req.Count))
		if key == nil {
			panic(errors.New("no such pre-key"))
		}
		res["bundle"] = &bundle{
			RegistrationID: device.RegistrationID,
			Identity:       device.IdentityKey.Pub[:],
			SignedID:       device.SignedPreKey.KeyID,
			SignedKey:      device.SignedPreKey.Pub[:],
			Signature:      device.SignedPreKey.Signature[:],
			PreKeyID:       key.KeyID,
			PreKey:         key.Pub[:],
		}
	case "encrypt":
		var remote *prekey.Bundle
		if b := req.Bundle; b != nil {
			remote = prekey.NewBundle(
				b.RegistrationID, uint32(parse(req.To).Device),
				optional.NewOptionalUint32(b.PreKeyID), b.SignedID,
				ecc.NewDjbECPublicKey([32]byte(b.PreKey)), ecc.NewDjbECPublicKey([32]byte(b.SignedKey)), [64]byte(b.Signature),
				identity.NewKey(ecc.NewDjbECPublicKey([32]byte(b.Identity))),
			)
		}
		node, _, err := internals.EncryptMessageForDevice(ctx, req.Data, parse(req.To), remote, nil, nil)
		check(err)
		res["type"] = node.Attrs["type"]
		res["data"] = node.Content
	case "decrypt":
		node := &waBinary.Node{Tag: "enc", Attrs: waBinary.Attrs{"v": "2", "type": req.Type}, Content: req.Data}
		plaintext, _, err := internals.DecryptDM(ctx, node, parse(req.To), req.Type == "pkmsg", time.Now())
		check(err)
		res["data"] = plaintext
	case "group-encrypt":
		name := protocol.NewSenderKeyName(parse(req.Chat).String(), device.LID.SignalAddress())
		builder := groups.NewGroupSessionBuilder(device, serializer)
		distribution := must(builder.Create(ctx, name))
		padded := append(append([]byte{}, req.Data...), 1)
		message := must(groups.NewGroupCipher(builder, name, device).Encrypt(ctx, padded))
		res["distribution"] = distribution.Serialize()
		res["data"] = message.SignedSerialize()
	case "group-process":
		internals.HandleSenderKeyDistributionMessage(ctx, parse(req.Chat), parse(req.To), req.Data)
	case "group-decrypt":
		node := &waBinary.Node{Tag: "enc", Attrs: waBinary.Attrs{"v": "2", "type": "skmsg"}, Content: req.Data}
		plaintext, _, err := internals.DecryptGroupMsg(ctx, node, parse(req.To), parse(req.Chat), time.Now())
		check(err)
		res["data"] = plaintext
	case "migrate-lid":
		return res, device.Sessions.MigratePNToLID(ctx, parse(req.PN), parse(req.LID))
	case "has-session":
		res["value"] = must(device.Sessions.HasSession(ctx, parse(req.To).SignalAddress().String()))
	case "put-sync-key":
		return res, device.AppStateKeys.PutAppStateSyncKey(ctx, req.Data, store.AppStateSyncKey{
			Data: req.Extra, Fingerprint: []byte{8, 1}, Timestamp: req.Number,
		})
	case "latest-sync-key":
		res["data"] = must(device.AppStateKeys.GetLatestAppStateSyncKeyID(ctx))
	case "app-state":
		version, hash, err := device.AppState.GetAppStateVersion(ctx, req.Name)
		check(err)
		res["version"] = version
		res["hash"] = hash[:]
	case "encode-patch":
		// The server numbers a patch; the test stands in for it here.
		patch := appstate.BuildPin(parse(req.To), req.Uploaded)
		version, hash, err := device.AppState.GetAppStateVersion(ctx, string(patch.Type))
		check(err)
		keyID := must(device.AppStateKeys.GetLatestAppStateSyncKeyID(ctx))
		encoded := must(appstate.NewProcessor(device, s.log).EncodePatch(ctx, keyID, appstate.HashState{Version: version, Hash: hash}, patch))
		var numbered waServerSync.SyncdPatch
		check(proto.Unmarshal(encoded, &numbered))
		numbered.Version = &waServerSync.SyncdVersion{Version: proto.Uint64(version + 1)}
		res["data"] = must(proto.Marshal(&numbered))
		res["name"] = string(patch.Type)
	case "apply-patches":
		version, hash, err := device.AppState.GetAppStateVersion(ctx, req.Name)
		check(err)
		list := &appstate.PatchList{Name: appstate.WAPatchName(req.Name)}
		for _, raw := range req.Patches {
			var patch waServerSync.SyncdPatch
			check(proto.Unmarshal(raw, &patch))
			list.Patches = append(list.Patches, &patch)
		}
		mutations, state, err := appstate.NewProcessor(device, s.log).DecodePatches(ctx, list, appstate.HashState{Version: version, Hash: hash}, true)
		check(err)
		check(device.AppState.PutAppStateVersion(ctx, req.Name, state.Version, state.Hash))
		indexes := make([][]string, len(mutations))
		for i, mutation := range mutations {
			indexes[i] = mutation.Index
		}
		res["indexes"] = indexes
		res["version"] = state.Version
		res["hash"] = state.Hash[:]
	case "put-secret":
		return res, device.MsgSecrets.PutMessageSecret(ctx, parse(req.Chat), parse(req.To), req.Message, req.Data)
	case "get-secret":
		secret, _, err := device.MsgSecrets.GetMessageSecret(ctx, parse(req.Chat), parse(req.To), req.Message)
		check(err)
		res["data"] = secret
	case "put-token":
		token := store.PrivacyToken{User: parse(req.To), Token: req.Data, Timestamp: time.Unix(req.Number, 0)}
		if req.Sender != 0 {
			token.SenderTimestamp = time.Unix(req.Sender, 0)
		}
		return res, device.PrivacyTokens.PutPrivacyTokens(ctx, token)
	case "get-token":
		token := must(device.PrivacyTokens.GetPrivacyToken(ctx, parse(req.To)))
		if token != nil {
			res["data"] = token.Token
			res["number"] = token.Timestamp.Unix()
			if !token.SenderTimestamp.IsZero() {
				res["sender"] = token.SenderTimestamp.Unix()
			}
		}
	default:
		return nil, fmt.Errorf("unknown operation %q", req.Op)
	}
	return
}

func main() {
	s := &server{clients: map[string]*whatsmeow.Client{}, log: waLog.Noop}
	output := json.NewEncoder(os.Stdout)
	// libsignal prints its errors to stdout, where only answers belong
	os.Stdout = must(os.OpenFile(os.DevNull, os.O_WRONLY, 0))
	if os.Getenv("INTEROP_LOG") != "" {
		os.Stdout = os.Stderr
		s.log = waLog.Stdout("interop", "DEBUG", false)
	}
	input := bufio.NewScanner(os.Stdin)
	input.Buffer(make([]byte, 1<<20), 1<<26)
	for input.Scan() {
		var req request
		if err := json.Unmarshal(input.Bytes(), &req); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		res, err := s.run(context.Background(), &req)
		if res == nil {
			res = result{}
		}
		res["id"] = req.ID
		if err != nil {
			res["error"] = err.Error()
		}
		if err = output.Encode(res); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
	}
}
