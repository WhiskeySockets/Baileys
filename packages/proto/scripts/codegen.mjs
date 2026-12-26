#!/usr/bin/env node
// Generates compact, lazy-loaded, single-pass flat-buffer ESM bindings (index.js) from WAProto.proto.
// Hot send/receive/history-sync message types get compact, monomorphic, JIT-friendly specialized
// encoders & decoders while all 656 messages remain lazily materialized.

import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import protobuf from 'protobufjs'

const here = dirname(fileURLToPath(import.meta.url))
const pkgRoot = resolve(here, '..')

const TYPE_CODES = {
	double: 0,
	float: 1,
	int32: 2,
	uint32: 3,
	sint32: 4,
	int64: 5,
	uint64: 6,
	sint64: 7,
	fixed32: 8,
	sfixed32: 9,
	fixed64: 10,
	sfixed64: 11,
	bool: 12,
	string: 13,
	bytes: 14
}

const WIRE_TYPES = [1, 5, 0, 0, 0, 0, 0, 0, 5, 5, 1, 1, 0, 2, 2, 0, 2, 2]

// Hot message types on send, receive, media and history-sync paths.
// Large types specify their hot field subset so generated _enc and _decode stay tiny (< 2 KB)
// and always tier up to FTL (Bun) / TurboFan (Node); rare fields fall through cleanly.
const HOT_TYPES = new Map([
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
	['proto.Message.FutureProofMessage', null]
])

function getTypeCode(field) {
	if (field.map) return 17
	if (field.resolvedType) {
		return field.resolvedType instanceof protobuf.Enum ? 15 : 16
	}
	const tc = TYPE_CODES[field.type]
	if (tc === undefined) throw new Error(`Unsupported proto type: ${field.type}`)
	return tc
}

function getMapKeyVal(field) {
	const kt = TYPE_CODES[field.keyType]
	if (kt === undefined) throw new Error(`Unsupported map key type: ${field.keyType}`)
	let vt
	if (field.resolvedType) {
		vt = field.resolvedType instanceof protobuf.Enum ? 15 : 16
	} else {
		vt = TYPE_CODES[field.type]
	}
	return kt | (vt << 8)
}

function fullPath(obj) {
	return obj.fullName.replace(/^\./, '')
}

function emitEnum(en) {
	const pairs = []
	for (const [k, v] of Object.entries(en.values)) {
		pairs.push(JSON.stringify(k), String(v))
	}
	return `$E([${pairs.join(',')}])`
}

function emitSpecialized(type, sortedFields, hotFields) {
	if (sortedFields.some(f => f.map)) return '0'

	const refMap = new Map()
	const getRefVar = ref => {
		let v = refMap.get(ref)
		if (!v) {
			v = `_t${refMap.size}`
			refMap.set(ref, v)
		}
		return v
	}

	const fieldInfos = sortedFields.map((f, ord) => {
		const tc = getTypeCode(f)
		const isRep = !!f.repeated
		const isPacked = isRep && !!f.packed && tc !== 13 && tc !== 14 && tc !== 16
		const isOpt = !isRep && !!f.options?.proto3_optional
		const wt = isPacked ? 2 : WIRE_TYPES[tc]
		const tag = ((f.id << 3) | wt) >>> 0
		const ref = tc === 16 ? fullPath(f.resolvedType) : null
		return { f, ord, id: f.id, name: f.name, tc, isRep, isPacked, isOpt, tag, ref }
	})

	const activeFields = hotFields ? fieldInfos.filter(fi => hotFields.has(fi.name)) : fieldInfos
	for (const fi of activeFields) {
		if (fi.ref) fi.refVar = getRefVar(fi.ref)
	}

	const refExpr = (refVar, ref) => `(${refVar}||(${refVar}=_resolve(${JSON.stringify(ref)})))`

	const scalarEncStmt = (tc, v) => {
		switch (tc) {
			case 0: return `_wDouble(${v});`
			case 1: return `_wFloat(${v});`
			case 2: case 15: return `_wI32(${v});`
			case 3: return `_wV32(${v});`
			case 4: return `_wV32(((${v}<<1)^(${v}>>31))>>>0);`
			case 5: case 6: return `_wV64(${v},false);`
			case 7: return `_wV64(${v},true);`
			case 8: case 9: return `_wF32(${v}>>>0);`
			case 10: case 11: return `_toBits(${v});_wF32(_tLo);_wF32(_tHi);`
			case 12: return `if(_ep+1>_eb.length)_grow(_ep+1);_eb[_ep++]=${v}?1:0;`
			case 13: return `_wStrVal(${v});`
			case 14: return `_wBytVal(${v});`
			default: return `_wScalar(${tc},${v});`
		}
	}

	const emitFieldEnc = fi => {
		const { tc, isRep, isPacked, tag, ref, refVar } = fi
		if (isRep) {
			if (isPacked) {
				return `{const L=v.length;if(L){_wTag(${tag});const lp=_ep++;for(let i=0;i<L;i++){${scalarEncStmt(tc, 'v[i]')}}_patchLen(lp);}}`
			}
			if (tc === 16) {
				return `{const L=v.length;if(L){const c=${refExpr(refVar, ref)};for(let i=0;i<L;i++){_wTag(${tag});const lp=_ep++;c._enc(v[i],depth+1);_patchLen(lp);}}}`
			}
			if (tc === 13) return `{for(let i=0;i<v.length;i++)_eStr(${tag},v[i]);}`
			if (tc === 14) return `{for(let i=0;i<v.length;i++)_eByt(${tag},v[i]);}`
			return `{for(let i=0;i<v.length;i++){_wTag(${tag});${scalarEncStmt(tc, 'v[i]')}}}`
		}
		if (tc === 16) return `{_wTag(${tag});const lp=_ep++;${refExpr(refVar, ref)}._enc(v,depth+1);_patchLen(lp);}`
		if (tc === 13) return `_eStr(${tag},v);`
		if (tc === 14) return `_eByt(${tag},v);`
		if (tc === 3) return `_eV32(${tag},v);`
		if (tc === 2 || tc === 15) return `_eI32(${tag},v);`
		if (tc === 12) return `_eBool(${tag},v);`
		if (tc === 5 || tc === 6) return `_eV64(${tag},v);`
		return `{_wTag(${tag});${scalarEncStmt(tc, 'v')}}`
	}

	// Single-pass _enc(m, depth):
	// - proto.Message (122 fields, 1-2 keys set): Object.keys(m) + hot switch with 2-key swap (no fallback!).
	// - All other hot types: direct ascending-order `if ((v = m.f) != null)` checks (zero Object.keys,
	//   immune to out-of-order JS property keys, monomorphic submessage calls!).
	let encBody
	if (fullPath(type) === 'proto.Message') {
		const cases = activeFields
			.map(fi => `case ${JSON.stringify(fi.name)}:if(${fi.ord}<prev){_ep=sp;_encSparse(m,byName,depth);return;}prev=${fi.ord};${emitFieldEnc(fi)}break;`)
			.join('')
		encBody = `if(depth>100)throw Error("max depth exceeded");const ks=Object.keys(m);const n=ks.length;if(n===0)return;const sp=_ep;let prev=-1;for(let i=0;i<n;i++){const k=ks[i];const v=m[k];if(v==null)continue;switch(k){${cases}default:if(byName[k]!==undefined){_ep=sp;_encSparse(m,byName,depth);return;}break;}}`
	} else {
		// Ensure all fields have refVar if they are messages so direct encode covers 100% of fields cleanly.
		for (const fi of fieldInfos) {
			if (fi.ref && !fi.refVar) fi.refVar = getRefVar(fi.ref)
		}
		const check = fi => {
			if (fi.isRep) return `if((v=m.${fi.name})!==emptyArray&&v!=null&&v.length)`
			if (fi.isOpt || fi.tc === 16) return `if((v=m.${fi.name})!=null)`
			return `if((v=m.${fi.name})!=null&&hasOwn.call(m,${JSON.stringify(fi.name)}))`
		}
		encBody = `if(depth>100)throw Error("max depth exceeded");let v;${fieldInfos.map(fi => `${check(fi)}${emitFieldEnc(fi)}`).join('')}`
	}

	// Specialized _decode(b, p, end, depth) — ONLY activeFields in switch; rest go to _decOther!
	const readScalarExpr = (tc, target, endVar) => {
		switch (tc) {
			case 0: return `${target}=_rDouble(b,p,${endVar});p=_rPos;`
			case 1: return `${target}=_rFloat(b,p,${endVar});p=_rPos;`
			case 2: case 15: return `if(p<${endVar}&&b[p]<128)${target}=b[p++];else{${target}=_rV32Slow(b,p,${endVar})|0;p=_rPos;}`
			case 3: return `if(p<${endVar}&&b[p]<128)${target}=b[p++];else{${target}=_rV32Slow(b,p,${endVar});p=_rPos;}`
			case 4: return `{let vv;if(p<${endVar}&&b[p]<128)vv=b[p++];else{vv=_rV32Slow(b,p,${endVar});p=_rPos;}${target}=(vv>>>1)^-(vv&1);}`
			case 5: return `${target}=_rV64(b,p,${endVar},false,false);p=_rPos;`
			case 6: return `${target}=_rV64(b,p,${endVar},true,false);p=_rPos;`
			case 7: return `${target}=_rV64(b,p,${endVar},false,true);p=_rPos;`
			case 8: return `${target}=_rF32U(b,p,${endVar});p=_rPos;`
			case 9: return `${target}=_rF32U(b,p,${endVar})|0;p=_rPos;`
			case 10: return `${target}=_rF64L(b,p,${endVar},true);p=_rPos;`
			case 11: return `${target}=_rF64L(b,p,${endVar},false);p=_rPos;`
			case 12: return `if(p<${endVar}&&b[p]<128)${target}=b[p++]!==0;else{${target}=_rV32Slow(b,p,${endVar})!==0;p=_rPos;}`
			case 13: return `{let ln;if(p<${endVar}&&b[p]<128)ln=b[p++];else{ln=_rV32Slow(b,p,${endVar});p=_rPos;}const e=p+ln;if(e>${endVar})throw _oob(p,ln,${endVar});${target}=_rUtf8(b,p,e);p=e;}`
			case 14: return `{let ln;if(p<${endVar}&&b[p]<128)ln=b[p++];else{ln=_rV32Slow(b,p,${endVar});p=_rPos;}const e=p+ln;if(e>${endVar})throw _oob(p,ln,${endVar});${target}=ln===0?_emptyBuf:b.subarray(p,e);p=e;}`
			default: return `${target}=_rScalar(${tc},b,p,${endVar});p=_rPos;`
		}
	}

	const decodeCases = activeFields.map(fi => {
		const { id, name, tc, isRep, ref, refVar } = fi
		if (isRep) {
			if (tc === 16) {
				return `case ${id}:{let a=m.${name};if(a===emptyArray)a=m.${name}=[];let ln;if(p<end&&b[p]<128)ln=b[p++];else{ln=_rV32Slow(b,p,end);p=_rPos;}const e=p+ln;if(e>end)throw _oob(p,ln,end);a.push(${refExpr(refVar, ref)}._decode(b,p,e,depth+1));p=e;break;}`
			}
			if (tc === 13 || tc === 14) {
				return `case ${id}:{let a=m.${name};if(a===emptyArray)a=m.${name}=[];let vv;${readScalarExpr(tc, 'vv', 'end')}a.push(vv);break;}`
			}
			return `case ${id}:{let a=m.${name};if(a===emptyArray)a=m.${name}=[];if((tag&7)===2){let ln;if(p<end&&b[p]<128)ln=b[p++];else{ln=_rV32Slow(b,p,end);p=_rPos;}const pe=p+ln;if(pe>end)throw _oob(p,ln,end);while(p<pe){let vv;${readScalarExpr(tc, 'vv', 'pe')}a.push(vv);}if(p!==pe)throw _oob(p,0,pe);}else{let vv;${readScalarExpr(tc, 'vv', 'end')}a.push(vv);}break;}`
		}
		if (tc === 16) {
			return `case ${id}:{let ln;if(p<end&&b[p]<128)ln=b[p++];else{ln=_rV32Slow(b,p,end);p=_rPos;}const e=p+ln;if(e>end)throw _oob(p,ln,end);m.${name}=${refExpr(refVar, ref)}._decode(b,p,e,depth+1);p=e;break;}`
		}
		return `case ${id}:${readScalarExpr(tc, `m.${name}`, 'end')}break;`
	}).join('')

	const defaultClause = hotFields
		? `default:p=_decOther(m,byId,tag,b,p,end,depth);break;`
		: `default:p=_skip(b,p,end,tag&7,depth);break;`

	const decodeBody = `if(depth>100)throw Error("maximum nesting depth exceeded");const m=new RawMsg();while(p<end){let tag=b[p++];if(tag>=128){tag=_rV32Slow(b,p-1,end);p=_rPos;}switch(tag>>>3){${decodeCases}${defaultClause}}}if(p!==end)throw _oob(p,0,end);return m;`

	// Monomorphic Msg.encode and Msg.decode calling local _enc / _decode directly (zero megamorphic wrapper!)
	let encodeFn
	if (fullPath(type) === 'proto.Message') {
		// Ultra-fast 1-pass direct path for single-key { conversation: "..." } returning Buffer (consistent with _finishEncode)
		encodeFn = `Msg.encode=function encode(m,w,q){if(w===undefined){const conv=m.conversation;if(conv!=null){const ks=Object.keys(m);if(ks.length===1){const n=conv.length;if(n<128){const out=_allocBuf(2+n);out[0]=10;out[1]=n;let i=0;for(;i<n;i++){const c=conv.charCodeAt(i);if(c>=128)break;out[2+i]=c;}if(i===n)return new Encoded(out);}}}}const depth=q===undefined?0:q;if(depth>100)throw Error("max depth exceeded");const sp=_ep;try{_enc(m,depth);return _finishEncode(sp,w);}catch(err){_ep=sp;if(sp===0&&_eb.length>_BASE_CAP)_eb=_allocScratch(_BASE_CAP);throw err;}};`
	} else {
		encodeFn = `Msg.encode=function encode(m,w,q){const depth=q===undefined?0:q;if(depth>100)throw Error("max depth exceeded");const sp=_ep;try{_enc(m,depth);return _finishEncode(sp,w);}catch(err){_ep=sp;if(sp===0&&_eb.length>_BASE_CAP)_eb=_allocScratch(_BASE_CAP);throw err;}};`
	}

	const decodeFn = `Msg.decode=function decode(r,l,e,n){const depth=n===undefined?0:n;if(r instanceof Uint8Array){const end=l===undefined?r.length:l;if(end>r.length)throw _oob(0,end,r.length);return _decode(r,0,end,depth);}return _decodeSlow(_decode,r,l,depth);};`
	const refDecls = [...refMap.entries()].map(([, v]) => v).join(',')

	// Inlined per-type RawMsg constructor (avoids loop over repeated[] in hot decoders while still giving fresh mutable arrays!)
	const repInits = fieldInfos.filter(fi => fi.isRep).map(fi => `this.${fi.name}=[];`).join('')
	const rawCtor = `function FastRaw(){${repInits}}FastRaw.prototype=Msg.prototype;`
	const fastDecodeBody = decodeBody.replace('new RawMsg()', 'new FastRaw()')

	return `(Msg,RawMsg,byId,byName)=>{${refDecls ? `let ${refDecls};` : ''}${rawCtor}function _enc(m,depth){${encBody}}function _decode(b,p,end,depth){${fastDecodeBody}}Msg._enc=_enc;Msg._decode=_decode;${encodeFn}${decodeFn}}`
}

function emitMessage(type) {
	const name = fullPath(type)
	const sortedFields = [...type.fieldsArray].sort((a, b) => a.id - b.id)
	const realOneofFields = new Set()
	const realOneofs = []
	for (const o of type.oneofsArray) {
		if (o.oneof.every(fname => type.fields[fname]?.options?.proto3_optional)) continue
		realOneofs.push(JSON.stringify(o.name), JSON.stringify(o.oneof))
		for (const fname of o.oneof) realOneofFields.add(fname)
	}
	const oneofArg = realOneofs.length ? `[${realOneofs.join(',')}]` : '0'

	const fieldDescs = sortedFields.map(f => {
		const tc = getTypeCode(f)
		let flags = 0
		if (f.repeated) {
			flags |= 1
			if (f.packed && tc !== 13 && tc !== 14 && tc !== 16) flags |= 2
		} else if (f.options?.proto3_optional) {
			flags |= 4
		}
		if (realOneofFields.has(f.name)) flags |= 8
		const parts = [String(f.id), JSON.stringify(f.name), String(tc), String(flags)]
		if (tc === 15 || tc === 16) {
			parts.push(JSON.stringify(fullPath(f.resolvedType)))
		} else if (tc === 17) {
			parts.push(f.resolvedType ? JSON.stringify(fullPath(f.resolvedType)) : '0')
			parts.push(String(getMapKeyVal(f)))
		}
		return `[${parts.join(',')}]`
	})

	const nestedEntries = []
	for (const n of type.nestedArray) {
		if (n instanceof protobuf.Enum) {
			nestedEntries.push(`$lazy(C,${JSON.stringify(n.name)},()=>${emitEnum(n)});`)
		} else if (n instanceof protobuf.Type) {
			nestedEntries.push(`$lazy(C,${JSON.stringify(n.name)},()=>${emitMessage(n)});`)
		}
	}
	const nestedArg = nestedEntries.length ? `C=>{${nestedEntries.join('')}}` : '0'
	const specArg = HOT_TYPES.has(name) ? emitSpecialized(type, sortedFields, HOT_TYPES.get(name)) : '0'

	return `$M(${JSON.stringify(name)},[${fieldDescs.join(',')}],${oneofArg},${nestedArg},${specArg})`
}

export function generateIndexJs(protoPath, outputPath) {
	const root = protobuf.loadSync(protoPath)
	root.resolveAll()

	const protoNs = root.lookup('proto')
	if (!protoNs) throw new Error('Expected top-level namespace "proto" in WAProto.proto')

	const runtime = readFileSync(join(here, 'runtime.js'), 'utf8')
	const lines = [
		'/*eslint-disable*/',
		runtime.trim(),
		'',
		'export const proto = ($root.proto = {});'
	]

	for (const n of protoNs.nestedArray) {
		if (n instanceof protobuf.Enum) {
			lines.push(`$lazy(proto,${JSON.stringify(n.name)},()=>${emitEnum(n)});`)
		} else if (n instanceof protobuf.Type) {
			lines.push(`$lazy(proto,${JSON.stringify(n.name)},()=>${emitMessage(n)});`)
		}
	}
	lines.push('export { $root as default };')

	writeFileSync(outputPath, lines.join('\n') + '\n', 'utf8')
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const protoPath = process.argv[2] ? resolve(process.argv[2]) : join(pkgRoot, 'WAProto.proto')
	const outPath = process.argv[3] ? resolve(process.argv[3]) : join(pkgRoot, 'index.js')
	generateIndexJs(protoPath, outPath)
	console.log(`Generated ${outPath}`)
}
