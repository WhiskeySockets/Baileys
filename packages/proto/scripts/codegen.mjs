// Generates index.js from WAProto.proto: runtime.js, followed by one `$M(...)` or `$E(...)` call per
// message or enum. runtime.js documents the arguments of both.

import { readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import protobuf from 'protobufjs'

const runtime = fileURLToPath(new URL('runtime.js', import.meta.url))

// The type codes and flags of runtime.js.
const SCALARS = ['double', 'float', 'int32', 'uint32', 'sint32', 'int64', 'uint64', 'sint64', 'fixed32', 'sfixed32', 'fixed64', 'sfixed64', 'bool', 'string', 'bytes']
const [STRING, BYTES, ENUM, MESSAGE, MAP] = [13, 14, 15, 16, 17]
const WIRE_TYPES = [1, 5, 0, 0, 0, 0, 0, 0, 5, 5, 1, 1, 0, 2, 2, 0, 2, 2]
const REPEATED = 1
const PACKED = 2
const OPTIONAL = 4
const ONEOF = 8

// These types occur in Baileys on the wire. Generate the reader and writer only, keeping
// the less common plain-object conversions on the shared implementation.
const WIRE_ONLY = new Set([
	'proto.ADVDeviceIdentity', 'proto.ADVSignedDeviceIdentity', 'proto.ADVSignedDeviceIdentityHMAC',
	'proto.CertChain', 'proto.CertChain.NoiseCertificate', 'proto.CertChain.NoiseCertificate.Details',
	'proto.ExternalBlobReference', 'proto.MediaRetryNotification', 'proto.Message.EventResponseMessage',
	'proto.Message.PollVoteMessage', 'proto.MessageSecretMessage', 'proto.ServerErrorReceipt',
	'proto.SyncdMutations', 'proto.SyncdSnapshot', 'proto.VerifiedNameCertificate',
	'proto.VerifiedNameCertificate.Details', 'proto.SessionStructure.PendingKeyExchange'
])

// The types every sent, received and synced message goes through, the common kinds of messages and the
// app state. They get code of their own, which the engine optimizes better than the shared loops in
// runtime.js. A type that is missing here, or renamed by WhatsApp, only loses that speed. Each one adds
// code that has to be compiled on first use. For large sparse types, only generate cases for frequent
// fields. The others use the field tables, which a specialized codec can usually avoid building.
export const HOT_TYPES = new Map([
	['proto.Message', new Set([
		'conversation', 'senderKeyDistributionMessage', 'imageMessage', 'extendedTextMessage',
		'documentMessage', 'audioMessage', 'videoMessage', 'protocolMessage', 'stickerMessage',
		'deviceSentMessage', 'messageContextInfo', 'viewOnceMessage', 'ephemeralMessage',
		'reactionMessage', 'viewOnceMessageV2', 'editedMessage'
	])],
	['proto.Message.ExtendedTextMessage', new Set([
		'text', 'matchedText', 'description', 'title', 'textArgb', 'backgroundArgb',
		'font', 'previewType', 'jpegThumbnail', 'contextInfo'
	])],
	['proto.Message.ImageMessage', new Set([
		'url', 'mimetype', 'caption', 'fileSha256', 'fileLength', 'height', 'width',
		'mediaKey', 'fileEncSha256', 'directPath', 'mediaKeyTimestamp', 'jpegThumbnail',
		'contextInfo', 'scansSidecar', 'scanLengths', 'viewOnce'
	])],
	['proto.Message.SenderKeyDistributionMessage', null],
	['proto.ContextInfo', new Set([
		'stanzaId', 'participant', 'quotedMessage', 'remoteJid', 'mentionedJid',
		'forwardingScore', 'isForwarded', 'expiration', 'ephemeralSettingTimestamp'
	])],
	['proto.MessageContextInfo', new Set([
		'deviceListMetadata', 'deviceListMetadataVersion', 'messageSecret', 'paddingBytes'
	])],
	['proto.DeviceListMetadata', null],
	['proto.WebMessageInfo', new Set([
		'key', 'message', 'messageTimestamp', 'status', 'participant', 'pushName',
		'broadcast', 'messageStubType', 'messageStubParameters', 'labels', 'reactions'
	])],
	['proto.MessageKey', null],
	['proto.HistorySync', new Set([
		'syncType', 'conversations', 'statusV3Messages', 'chunkOrder', 'progress', 'pushnames'
	])],
	['proto.Conversation', new Set([
		'id', 'messages', 'newJid', 'oldJid', 'lastMsgTimestamp', 'unreadCount',
		'conversationTimestamp', 'name', 'displayName', 'pnJid', 'lidJid', 'muteEndTime', 'pinned', 'archived'
	])],
	['proto.HistorySyncMsg', null],
	['proto.Pushname', null],
	['proto.Message.ReactionMessage', null],
	['proto.Message.DeviceSentMessage', null],
	['proto.Message.FutureProofMessage', null],
	['proto.Message.AudioMessage', null],
	['proto.Message.VideoMessage', null],
	['proto.Message.DocumentMessage', null],
	['proto.Message.StickerMessage', null],
	['proto.Message.LocationMessage', null],
	['proto.Message.ContactMessage', null],
	['proto.Message.PollCreationMessage', null],
	['proto.Message.PollCreationMessage.Option', null],
	['proto.Message.AppStateSyncKeyData', null],
	['proto.Message.AppStateSyncKeyFingerprint', null],
	['proto.SyncdPatch', null],
	['proto.SyncdMutation', null],
	['proto.SyncdRecord', null],
	['proto.SyncdIndex', null],
	['proto.SyncdValue', null],
	['proto.KeyId', null],
	['proto.SyncActionData', null],
	['proto.SyncActionValue', new Set([
		'timestamp', 'starAction', 'contactAction', 'muteAction', 'pinAction', 'archiveChatAction',
		'markChatAsReadAction', 'statusPrivacy', 'pushNameSetting'
	])],
	['proto.SyncActionValue.StarAction', null],
	['proto.SyncActionValue.PushNameSetting', null],
	['proto.SyncActionValue.ContactAction', null],
	['proto.SyncActionValue.MuteAction', null],
	['proto.SyncActionValue.PinAction', null],
	['proto.SyncActionValue.ArchiveChatAction', null],
	['proto.SyncActionValue.MarkChatAsReadAction', null],
	['proto.SyncActionValue.StatusPrivacyAction', null],
	['proto.SyncActionValue.StatusPrivacyAction.CustomList', null],
	['proto.Message.GroupInviteMessage', null],
	['proto.Message.ProtocolMessage', new Set([
		'key', 'type', 'ephemeralExpiration', 'ephemeralSettingTimestamp', 'editedMessage', 'timestampMs'
	])],
	['proto.ClientPayload', null],
	['proto.ClientPayload.UserAgent', null],
	['proto.ClientPayload.UserAgent.AppVersion', null],
	['proto.ClientPayload.WebInfo', null],
	['proto.ClientPayload.DevicePairingRegistrationData', null],
	['proto.HandshakeMessage', null],
	['proto.HandshakeMessage.ClientHello', null],
	['proto.HandshakeMessage.ClientFinish', null],
	['proto.HandshakeMessage.ServerHello', null],
	['proto.RecordStructure', null],
	['proto.SessionStructure', null],
	['proto.SessionStructure.Chain', null],
	['proto.SessionStructure.Chain.ChainKey', null],
	['proto.SessionStructure.Chain.MessageKey', null],
	['proto.SessionStructure.PendingPreKey', null],
	['proto.SyncdVersion', null],
	['proto.SyncActionValue.SyncActionMessageRange', null],
	['proto.SyncActionValue.SyncActionMessage', null],
	['proto.PreKeySignalMessage', null],
	...Array.from(WIRE_ONLY, path => [path, null])
])

const str = value => JSON.stringify(value)
const pathOf = type => type.fullName.slice(1)

function valueCode(field) {
	if (field.resolvedType) return field.resolvedType instanceof protobuf.Enum ? ENUM : MESSAGE
	const code = SCALARS.indexOf(field.type)
	if (code < 0) throw new Error(`${field.fullName}: unsupported type ${field.type}`)
	return code
}

// What the runtime has to know about a field.
function describe(field, ids) {
	// The schema is proto3. These kinds of proto2 and editions need code that the runtime does not have.
	const unsupported = field.required ? 'required' : field.delimited ? 'group' : field.options?.default !== undefined ? 'explicit default' : ''
	if (unsupported) throw new Error(`${field.fullName}: unsupported kind of field: ${unsupported}`)
	const code = field.map ? MAP : valueCode(field)
	let flags = 0
	if (field.repeated) flags = REPEATED | (field.packed && code !== STRING && code !== BYTES && code !== MESSAGE ? PACKED : 0)
	else if (field.options?.proto3_optional) flags = OPTIONAL
	else if (field.partOf) flags = ONEOF

	let extra = 0
	if (field.map) {
		extra = SCALARS.indexOf(field.keyType) | (valueCode(field) << 8)
	} else if (code === ENUM) extra = Object.values(field.resolvedType.values)[0]
	const wire = flags & PACKED ? 2 : WIRE_TYPES[code]
	const ref = ids.get(field.resolvedType)
	if (field.resolvedType && !ref) throw new Error(`${field.fullName}: missing type ${field.type}`)
	return { id: field.id, name: field.name, code, flags, ref, extra, tag: ((field.id << 3) | wire) >>> 0 }
}

function emitField({ id, name, code, flags, ref, extra }) {
	const parts = [id, name, code, flags]
	if (ref || extra) parts.push(extra)
	if (ref) parts.push(ref)
	return parts.join(' ')
}

function emitEnum(type) {
	return `$E([${Object.entries(type.values).flatMap(([name, value]) => [str(name), value])}])`
}

// Tagged writers of the runtime, by type code. The other types are too rare here for one.
const WRITERS = { 2: '_eI32', 3: '_eV32', 5: '_eV64', 6: '_eV64', 12: '_eBool', 13: '_eStr', 14: '_eByt', 15: '_eI32' }

const READERS = {
	2: '_rV32(b,p,E)|0',
	3: '_rV32(b,p,E)',
	5: '_rV64(b,p,E,false)',
	6: '_rV64(b,p,E,true)',
	12: '_rV32(b,p,E)!==0',
	13: '_rStr(b,p,E)',
	14: '_rBytes(b,p,E)',
	15: '_rV32(b,p,E)|0'
}

// Conversions from and to plain objects. `v` needs none where there is no entry. The other types go
// through _fromPlain and _toPlain.
const FROM = { 2: 'v|0', 3: 'v>>>0', 5: '_fromLong(v,false)', 6: '_fromLong(v,true)', 8: 'v>>>0', 12: '!!v', 13: 'String(v)' }
const TO = { 2: 'v', 3: 'v', 5: '_toLong(v,o,false)', 6: '_toLong(v,o,true)', 8: 'v', 12: 'v', 13: 'v', 14: '_toBytes(v,o)' }

// These calls often start from numbers in Baileys. Inline the common cases only here,
// so messages that mostly come from JSON do not pay to compile the extra code.
const NUMERIC_INPUTS = new Set([
	'proto.WebMessageInfo', 'proto.Conversation', 'proto.Message.GroupInviteMessage', 'proto.SyncActionValue.StatusPrivacyAction'
])

// Code for the types in HOT_TYPES. It does what the same functions of `codec` in runtime.js do.
function emitSpecialized(type, fields, hotFields, id, fast) {
	const ordered = [...fields].sort((a, b) => a.id - b.id)
	const hot = hotFields ? ordered.filter(f => hotFields.has(f.name)) : ordered

	// Give each specialized codec its own binding. The engine can compile just the operation in
	// use, without compiling a factory and parsing its nested functions on the first call.
	const self = `c${id}`
	const generic = `${self}.g()`
	const cls = ({ ref }) => fast.has(ref) ? `c${ref}` : `_types[${ref}]()`
	const read = (code, end) => (READERS[code] ?? `_rValue(${code},b,p,E)`).replace('E', end)

	// The g() method lazily supplies the generic codec. Its field array is in schema order.
	const known = f => `${generic}.fields[${fields.indexOf(f)}]`
	const isContainer = f => f.flags & REPEATED || f.code === MAP
	const write = (f, v) => {
		if (f.code === MESSAGE) return `{const lp=_open(${f.tag}),pe=_patchExtra;${cls(f)}.enc(${v},depth+1);_close(lp,pe);}`
		return WRITERS[f.code] ? `${WRITERS[f.code]}(${f.tag},${v});` : `{_wV32(${f.tag});_wNum(${f.code},${v});}`
	}
	const encode = f => {
		if (f.code === MAP) return `_encField(${known(f)},v,depth);`
		if (f.flags & PACKED) return `if(v.length){const lp=_open(${f.tag}),pe=_patchExtra;for(let i=0;i<v.length;i++)_wNum(${f.code},v[i]);_close(lp,pe);}`
		return f.flags & REPEATED ? `for(let i=0;i<v.length;i++)${write(f, 'v[i]')}` : write(f, 'v')
	}
	const decode = f => {
		if (f.code === MESSAGE) {
			const value = `${cls(f)}.decode(b,_rPos,e,depth+1)`
			return `{const e=_rEnd(b,p,end);${f.flags & REPEATED ? `m.${f.name}.push(${value})` : `m.${f.name}=${value}`};p=e;break;}`
		}
		if (!isContainer(f)) return `m.${f.name}=${read(f.code, 'end')};p=_rPos;break;`
		if (f.code === STRING || f.code === BYTES) return `m.${f.name}.push(${read(f.code, 'end')});p=_rPos;break;`
		if (f.code === MAP) return `p=_decField(m,${generic}.byId,tag,b,p,end,depth);break;`
		return `if((tag&7)===2){const e=_rEnd(b,p,end);for(p=_rPos;p<e;p=_rPos)m.${f.name}.push(${read(f.code, 'e')});${f.code >= 5 && f.code <= 7 ? '_past(p,e);' : ''}}else{m.${f.name}.push(${read(f.code, 'end')});p=_rPos;}break;`
	}

	// Where a message has one or two of very many fields, going by its keys (as _fieldsOf does) is cheaper
	// than asking for every field. Keys in another order than the field numbers are left to `generic`. That
	// has to be known before anything is written, because starting over would write nested messages twice.
	// WebMessageInfo is constructed with its repeated fields first. Its keys are almost never
	// in wire order, so read its properties directly even when the schema grows.
	const byKeys = pathOf(type) !== 'proto.WebMessageInfo' && (ordered.length > 70 || pathOf(type) === 'proto.Message.ProtocolMessage')
	// Conversation and ContextInfo initialize repeated fields in their constructor before field 1,
	// so key-order checks in toObject would always fall back to generic.
	const byKeysTo = byKeys && pathOf(type) !== 'proto.Conversation' && pathOf(type) !== 'proto.ContextInfo'
	// A two-field message starting with the first field is already ordered. This covers
	// timestamp plus action without materializing the whole SyncActionValue table.
	const checkOrder = (order, fallback) => {
		const first = order === 'id' ? ordered[0] : fields[0]
		return `if(keys.length>1&&!(keys.length===2&&keys[0]===${str(first?.name)})){const byName=${generic}.byName;for(let i=0,last=0;i<keys.length;i++){const f=byName[keys[i]];if(f===undefined)continue;if(f.${order}<last)return ${fallback};last=f.${order};}}`
	}
	// Lists and maps count when they are inherited, too, and the keys do not show those.
	const inherits = otherwise => (ordered.some(isContainer) ? `if(!${generic}.isPlain(m))return ${otherwise};` : '')
	let enc
	if (byKeys) {
		const cases = hot.map(f => `case ${str(f.name)}:if((v=m.${f.name})!=null){${encode(f)}}break;`)
		const sorted = checkOrder('id', `${generic}.enc(m,depth)`)
		const cold = `const f=${generic}.byName[keys[i]];if(f!==undefined&&(v=m[f.name])!=null)_encField(f,v,depth);`
		enc = `if(!(m instanceof ${self}.Message))return ${generic}.enc(m,depth);${inherits(`${generic}.enc(m,depth)`)}const keys=Object.getOwnPropertyNames(m);let v;${sorted}for(let i=0;i<keys.length;i++)switch(keys[i]){${cases.join('')}default:{${cold}}}`
	} else {
		const own = f => (f.flags & REPEATED ? '' : `&&hasOwn.call(m,${str(f.name)})`)
		enc = `let v;${ordered.map(f => `if((v=m.${f.name})!=null${own(f)}){${encode(f)}}`).join('')}`
	}
	const cases = hot.map(f => `case ${f.id}:${decode(f)}`).join('')

	const numbers = NUMERIC_INPUTS.has(pathOf(type))
	const set = f => {
		const field = known(f)
		if (f.code === MAP) return `_fromField(m,${field},v,depth,${self}.owner);`
		if (f.flags & REPEATED && (FROM[f.code] || f.code === MESSAGE)) {
			const item = f.code === MESSAGE
				? `if(!$util.isObject(x))throw _expected(${self}.owner,${field},"object");l[i]=${cls(f)}.Message.fromObject(x,depth+1);`
				: `l[i]=${FROM[f.code].replace(/\bv\b/g, 'x')};`
			return `if(!Array.isArray(v))throw _expected(${self}.owner,${field},"array");const l=m.${f.name};for(let i=0;i<v.length;i++){const x=v[i];${item}}`
		}
		if (f.flags & REPEATED) return `m.${f.name}=_fromList(${field},v,depth,${self}.owner);`
		const numeric = numbers && hot.includes(f)
		if (f.code === ENUM) {
			// _fromEnum also normalizes -0 when the enum defines zero.
			const direct = numeric ? `if(typeof v==="number"&&v!==0)m.${f.name}=v;else ` : ''
			return `${direct}if((v=_fromEnum(_types[${f.ref}],v))!==undefined)m.${f.name}=v;`
		}
		if (numeric && (f.code === 5 || f.code === 6)) {
			// A timestamp in seconds usually fits in the low word of a Long.
			return `m.${f.name}=typeof v==="number"&&(v>>>0)===v?new $Long(v,0,${f.code === 6}):${FROM[f.code]};`
		}
		if (f.code === BYTES) return `if((v=_fromBytes(v))!==undefined)m.${f.name}=v;`
		if (FROM[f.code]) return `m.${f.name}=${FROM[f.code]};`
		if (f.code === MESSAGE) return `if(!$util.isObject(v))throw _expected(${self}.owner,${field},"object");m.${f.name}=${cls(f)}.Message.fromObject(v,depth+1);`
		return `if((v=_fromPlain(${field},${f.code},v,depth,${self}.owner))!==undefined)m.${f.name}=v;`
	}
	// A falsy list leaves the constructor's empty array in place. Scalar zero still counts.
	// Iterating schema fields directly keeps fromObject O(fields) even when input objects carry many unknown keys.
	// For large sparse types (`byKeys`), emit compact `_fromAt` calls for cold fields to keep index.js small.
	const hotSet = byKeys ? new Set(hot) : null
	const assign = (f, idx) =>
		`if((v=d.${f.name})${f.flags & REPEATED ? '' : '!=null'}){${hotSet && !hotSet.has(f) ? `_fromAt(m,${self},${idx},v,depth);` : set(f)}}`
	const from = `let v;${fields.map(assign).join('')}`
	const oneofOf = new Map()
	for (const oneof of type.oneofsArray) {
		for (const fieldName of oneof.oneof) oneofOf.set(fieldName, oneof.name)
	}
	const hotOnly = hotFields ? new Set(hot) : null
	const inlineOneofs = byKeysTo || !!hotFields || pathOf(type) === 'proto.MessageKey' || pathOf(type) === 'proto.HistorySyncMsg'
	const put = f => {
		const field = known(f)
		if (f.code === MAP) return `_toField(d,${field},v,o,depth);`
		const value = f.code === MESSAGE ? `${cls(f)}.Message.toObject(v,o,depth+1)`
			: f.code === ENUM ? `o.enums===String?(_types[${f.ref}][v]??v):v`
			: (TO[f.code] ?? `_toPlain(${field},${f.code},v,o,depth)`)
		if (f.flags & REPEATED) return `if(v.length){const l=d.${f.name}=[];for(let i=0;i<v.length;i++){const x=v[i];l[i]=${value.replace(/\bv\b/g, 'x')};}}`
		const oneofName = inlineOneofs ? (f.flags & OPTIONAL ? `_${f.name}` : f.flags & ONEOF ? oneofOf.get(f.name) : null) : null
		return `d.${f.name}=${value};${oneofName ? `if(o.oneofs)d.${oneofName}=${str(f.name)};` : ''}`
	}
	let to
	if (byKeysTo) {
		const cases = hot.map(f => `case ${str(f.name)}:if((v=m.${f.name})!=null){${put(f)}}break;`)
		const sorted = checkOrder('id', `${generic}.toObject(m,o,depth)`)
		const cold = `const f=${generic}.byName[keys[i]];if(f!==undefined&&(v=m[f.name])!=null)_toField(d,f,v,o,depth);`
		to = `if(!(m instanceof ${self}.Message))return ${generic}.toObject(m,o,depth);${inherits(`${generic}.toObject(m,o,depth)`)}const keys=Object.getOwnPropertyNames(m);${sorted}for(let i=0;i<keys.length;i++)switch(keys[i]){${cases.join('')}default:{${cold}}}`
	} else {
		to = ordered.map(f => {
			if (hotOnly && !hotOnly.has(f)) {
				const idx = fields.indexOf(f)
				const guard = f.flags & REPEATED ? `(v=m.${f.name})&&v.length`
					: f.code === MAP ? `(v=m.${f.name})!=null`
					: `(v=m.${f.name})!=null&&hasOwn.call(m,${str(f.name)})`
				return `if(${guard})_toAt(d,${self},${idx},v,o,depth);`
			}
			return `if((v=m.${f.name})!=null${isContainer(f) ? '' : `&&hasOwn.call(m,${str(f.name)})`}){${put(f)}}`
		}).join('')
	}
	const containers = fields.filter(isContainer).map(f => `this.${f.name}=${f.code === MAP ? '{}' : '[]'};`).join('')
	const listInit = fields.filter(f => f.flags & REPEATED).map(f => `d.${f.name}=[];`).join('')
	const mapInit = fields.filter(f => f.code === MAP).map(f => `d.${f.name}={};`).join('')
	const defExpr = f => {
		if (f.code === MESSAGE) return 'null'
		if (f.code === BYTES) return 'o.bytes===String?"":o.bytes===Array?[]:$util.newBuffer([])'
		if (f.code === ENUM) return `o.enums===String?(_types[${f.ref}][${f.extra}]??${f.extra}):${f.extra}`
		if (f.code === 5 || f.code === 7 || f.code === 11) return '_toLong(new $Long(0,0,false),o,false)'
		if (f.code === 6 || f.code === 10) return '_toLong(new $Long(0,0,true),o,true)'
		if (f.code === 12) return 'false'
		if (f.code === 13) return '""'
		return '0'
	}
	const defInit = ordered.filter(f => !(f.flags & (REPEATED | OPTIONAL | ONEOF)) && f.code !== MAP).map(f => `d.${f.name}=${defExpr(f)};`).join('')
	const toInit = `${listInit ? `if(o.arrays||o.defaults){${listInit}}` : ''}${mapInit ? `if(o.objects||o.defaults){${mapInit}}` : ''}${defInit ? `if(o.defaults){${defInit}}` : ''}`
	const hasOneof = !inlineOneofs && ordered.some(f => f.flags & (OPTIONAL | ONEOF))
	const oneofBail = hasOneof ? `if(o.oneofs)return ${generic}.toObject(m,o,depth);` : ''
	const toReturn = 'return d;'

	const maxId = fields.reduce((a, f) => (f.id > a ? f.id : a), 0)
	const readTag = hotFields
		? 'let tag=b[p];if(tag<128)p++;else if(p+1<end&&b[p+1]<128){tag=(tag&127)|(b[p+1]<<7);p+=2;}else{tag=_rV32(b,p,end);p=_rPos;}'
		: 'let tag=b[p];if(tag<128)p++;else{tag=_rV32(b,p,end);p=_rPos;}'
	const decDefault = hotFields
		? `default:{const id=tag>>>3;p=id>${maxId}||id===0?_skip(b,p,end,tag&7,depth):_decField(m,byId||(byId=${generic}.byId),tag,b,p,end,depth);}`
		: 'default:p=_skip(b,p,end,tag&7,depth);'
	const parts = [
		`New:function(){${containers}}`,
		`enc(m,depth){if(depth>$util.recursionLimit)throw Error("max depth exceeded");${enc}}`,
		`decode(b,p,end,depth){if(depth>$Reader.recursionLimit)throw Error("maximum nesting depth exceeded");const m=new ${self}.New();${hotFields ? 'let byId;' : ''}while(p<end){${readTag}switch(tag>>>3){${cases}${decDefault}}}${fields.some(f => f.code >= 5 && f.code <= 7) ? 'if(depth>0)_past(p,end);' : ''}return m;}`
	]
	if (!WIRE_ONLY.has(pathOf(type)) && fields.length) {
		parts.push(`fromObject:function fromObject(d,depth){if(d instanceof ${self}.Message)return d;if(!$util.isObject(d))throw TypeError("."+${self}.owner+": object expected");if(depth===undefined)depth=0;if(depth>$util.recursionLimit)throw Error("maximum nesting depth exceeded");const m=new ${self}.New();${from}return m;}`)
		parts.push(`toObject:function toObject(m,o,depth){if(!o)o=_emptyOpts;${oneofBail}if(depth===undefined)depth=0;if(depth>$util.recursionLimit)throw Error("max depth exceeded");const d={};${toInit}let v;${to}${toReturn}}`)
	}
	return `const ${self}={${parts.join(',')}};`
}

function emitMessage(type, ids, fast) {
	const path = pathOf(type)
	const fields = type.fieldsArray.map(field => describe(field, ids))
	const oneofs = type.oneofsArray.some(oneof => !oneof.fieldsArray.every(field => field.options?.proto3_optional))
	const id = ids.get(type)
	const codec = fast.has(id) ? emitSpecialized(type, fields, HOT_TYPES.get(path), id, fast) : ''
	const args = [
		str(path),
		str(fields.map(emitField).join()),
		oneofs ? `{${type.oneofsArray.map(oneof => `${str(oneof.name)}:${str(oneof.oneof)}`)}}` : 0,
		codec ? `c${id}` : 0
	]
	while (args.at(-1) === 0) args.pop()
	return `${codec}${path}=$M(${args.join(',')});`
}

// Assign every declaration a slot before emitting any of them so forward and recursive
// references work. The runtime registers one entry per $M or $E call in this same order.
function declarations(parent) {
	return (parent.nestedArray ?? []).flatMap(type => [type, ...declarations(type)])
}

function emitTypes(parent) {
	const types = declarations(parent)
	const ids = new Map(types.map((type, index) => [type, index + 1]))
	const fast = new Set(types.filter(type => HOT_TYPES.has(pathOf(type))).map(type => ids.get(type)))
	return types.map(type => {
		const name = pathOf(type)
		if (type instanceof protobuf.Enum) return `${name}=${emitEnum(type)};`
		if (type instanceof protobuf.Type) return emitMessage(type, ids, fast)
		throw new Error(`${type.fullName}: only messages and enums are supported`)
	})
}

// generate.mjs calls this and appends the revision exports.
export function generateIndexJs(protoPath, outputPath) {
	const root = protobuf.loadSync(protoPath)
	root.resolveAll()
	if (root.nestedArray.length !== 1 || root.nestedArray[0].name !== 'proto') {
		throw new Error('WAProto.proto must have the package "proto" and nothing outside of it')
	}
	const lines = [
		'/*eslint-disable*/',
		// Keep the license block in the package. Explanatory line comments live in the source.
		readFileSync(runtime, 'utf8').replace(/^[ \t]*\/\/.*\n/gm, '').trim(),
		'',
		'export const proto = ($root.proto = {});',
		...emitTypes(root.nestedArray[0]),
		'_optional.clear();',
		'export { $root as default };'
	]
	writeFileSync(outputPath, `${lines.join('\n')}\n`)
}
