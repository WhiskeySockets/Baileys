// Compact, zero-Op flat-buffer protobuf runtime embedded into generated index.js.
// Keeps full API compatibility with protobufjs static-module output (create, encode, decode,
// fromObject, toObject, toJSON, getTypeUrl, Writer/Reader interop, Long, recursionLimit).

import $protobuf from "protobufjs/minimal.js";
import Long from "long";

if (!$protobuf.util.Long) {
	$protobuf.util.Long = Long;
	$protobuf.configure();
}

const $util = $protobuf.util;
const $root = $protobuf.roots["default"] || ($protobuf.roots["default"] = {});
const hasOwn = Object.prototype.hasOwnProperty;
const emptyArray = $util.emptyArray;
const emptyObject = $util.emptyObject;
const emptyBytes = new Uint8Array(0);
const _f64 = new Float64Array(1);
const _f32 = new Float32Array(_f64.buffer);
const _f8 = new Uint8Array(_f64.buffer);
const _te = new TextEncoder();
const _td = new TextDecoder();

// Size stack for length-delimited submessages & packed arrays during two-pass encode.
let _sz = new Int32Array(256);
let _szLen = 0;
let _szPos = 0;

function _szPush() {
	const i = _szLen++;
	if (i >= _sz.length) {
		const next = new Int32Array(_sz.length << 1);
		next.set(_sz);
		_sz = next;
	}
	return i;
}

function Encoded(b) {
	this._b = b;
}
Encoded.prototype.finish = function finish() {
	return this._b;
};

function _writeRawBytes(val, buf, pos) {
	buf.set(val, pos);
}

// --- Fast Long helpers for toObject / toJSON ---
function longToString(value, unsigned) {
	if (typeof value === "string") return value;
	if (typeof value === "number") return String(value);
	if (value && typeof value.low === "number" && typeof value.high === "number") {
		const lo = BigInt(value.low >>> 0);
		const hi = BigInt(value.high >>> 0);
		const combined = (hi << 32n) | lo;
		if (!unsigned && value.high < 0) return (combined - (1n << 64n)).toString();
		return combined.toString();
	}
	return String(value);
}

function longToNumber(value, unsigned) {
	if (typeof value === "number") return value;
	if (typeof value === "string") return Number(value);
	if (value && typeof value.low === "number" && typeof value.high === "number") {
		const lo = BigInt(value.low >>> 0);
		const hi = BigInt(value.high >>> 0);
		const combined = (hi << 32n) | lo;
		if (!unsigned && value.high < 0) return Number(combined - (1n << 64n));
		return Number(combined);
	}
	return Number(value);
}

function longToBigInt(value, unsigned) {
	if (typeof value === "bigint") return value;
	if (typeof value === "number") return BigInt(value);
	if (typeof value === "string") return BigInt(value);
	if (value && typeof value.low === "number" && typeof value.high === "number") {
		const lo = BigInt(value.low >>> 0);
		const hi = BigInt(value.high >>> 0);
		const combined = (hi << 32n) | lo;
		return !unsigned && value.high < 0 ? combined - (1n << 64n) : combined;
	}
	return BigInt(value);
}

// --- Varint & UTF-8 primitives ---
function _v32Len(v) {
	v >>>= 0;
	return v < 128 ? 1 : v < 16384 ? 2 : v < 2097152 ? 3 : v < 268435456 ? 4 : 5;
}

function _wV32(v, b, p) {
	v >>>= 0;
	while (v > 127) {
		b[p++] = (v & 127) | 128;
		v >>>= 7;
	}
	b[p++] = v;
	return p;
}

function _i32Len(v) {
	v |= 0;
	return v < 0 ? 10 : v < 128 ? 1 : v < 16384 ? 2 : v < 2097152 ? 3 : v < 268435456 ? 4 : 5;
}

function _wI32(v, b, p) {
	v |= 0;
	if (v >= 0) return _wV32(v, b, p);
	return _wU64Bits(v >>> 0, 0xffffffff, b, p);
}

function _u64BitsLen(lo, hi) {
	const part1 = ((lo >>> 28) | (hi << 4)) >>> 0;
	const part2 = hi >>> 24;
	return part2 === 0
		? part1 === 0
			? lo < 16384 ? (lo < 128 ? 1 : 2) : lo < 2097152 ? 3 : 4
			: part1 < 16384 ? (part1 < 128 ? 5 : 6) : part1 < 2097152 ? 7 : 8
		: part2 < 128 ? 9 : 10;
}

function _wU64Bits(lo, hi, b, p) {
	while (hi) {
		b[p++] = (lo & 127) | 128;
		lo = ((lo >>> 7) | (hi << 25)) >>> 0;
		hi >>>= 7;
	}
	while (lo > 127) {
		b[p++] = (lo & 127) | 128;
		lo >>>= 7;
	}
	b[p++] = lo;
	return p;
}

let _tLo = 0;
let _tHi = 0;

function _toBits(v) {
	if (typeof v === "number") {
		if (v === 0) {
			_tLo = 0;
			_tHi = 0;
			return;
		}
		const neg = v < 0;
		if (neg) v = -v;
		let lo = v >>> 0;
		let hi = ((v - lo) / 4294967296) >>> 0;
		if (neg) {
			hi = ~hi >>> 0;
			lo = ~lo >>> 0;
			if (++lo > 4294967295) {
				lo = 0;
				if (++hi > 4294967295) hi = 0;
			}
		}
		_tLo = lo;
		_tHi = hi;
		return;
	}
	if (typeof v === "string") {
		const l = Long.fromString(v);
		_tLo = l.low >>> 0;
		_tHi = l.high >>> 0;
		return;
	}
	if (v) {
		_tLo = v.low >>> 0;
		_tHi = v.high >>> 0;
		return;
	}
	_tLo = 0;
	_tHi = 0;
}

function _v64Len(v, zz) {
	if (typeof v === "number" && !zz && v >= 0 && v < 4294967296) {
		const lo = v >>> 0;
		return lo < 128 ? 1 : lo < 16384 ? 2 : lo < 2097152 ? 3 : lo < 268435456 ? 4 : 5;
	}
	_toBits(v);
	let lo = _tLo, hi = _tHi;
	if (zz) {
		const mask = hi >> 31;
		hi = (((hi << 1) | (lo >>> 31)) ^ mask) >>> 0;
		lo = ((lo << 1) ^ mask) >>> 0;
	}
	return _u64BitsLen(lo, hi);
}

function _wV64(v, b, p, zz) {
	if (typeof v === "number" && !zz && v >= 0 && v < 4294967296) {
		return _wV32(v, b, p);
	}
	_toBits(v);
	let lo = _tLo, hi = _tHi;
	if (zz) {
		const mask = hi >> 31;
		hi = (((hi << 1) | (lo >>> 31)) ^ mask) >>> 0;
		lo = ((lo << 1) ^ mask) >>> 0;
	}
	return _wU64Bits(lo, hi, b, p);
}

function _utf8Len(s) {
	const n = s.length;
	if (n === 0) return 0;
	if (n > 64 && typeof Buffer !== "undefined") return Buffer.byteLength(s);
	let len = 0;
	for (let i = 0; i < n; i++) {
		const c = s.charCodeAt(i);
		if (c < 128) len += 1;
		else if (c < 2048) len += 2;
		else if ((c & 0xfc00) === 0xd800 && i + 1 < n && (s.charCodeAt(i + 1) & 0xfc00) === 0xdc00) {
			i++;
			len += 4;
		} else len += 3;
	}
	return len;
}

function _wUtf8(s, b, p, byteLen) {
	const n = s.length;
	if (byteLen === n) {
		for (let i = 0; i < n; i++) b[p++] = s.charCodeAt(i);
		return p;
	}
	if (n <= 48) {
		for (let i = 0; i < n; i++) {
			let c = s.charCodeAt(i);
			if (c < 128) b[p++] = c;
			else if (c < 2048) {
				b[p++] = (c >> 6) | 192;
				b[p++] = (c & 63) | 128;
			} else if ((c & 0xfc00) === 0xd800 && i + 1 < n && (s.charCodeAt(i + 1) & 0xfc00) === 0xdc00) {
				c = 65536 + ((c & 1023) << 10) + (s.charCodeAt(++i) & 1023);
				b[p++] = (c >> 18) | 240;
				b[p++] = ((c >> 12) & 63) | 128;
				b[p++] = ((c >> 6) & 63) | 128;
				b[p++] = (c & 63) | 128;
			} else {
				b[p++] = (c >> 12) | 224;
				b[p++] = ((c >> 6) & 63) | 128;
				b[p++] = (c & 63) | 128;
			}
		}
		return p;
	}
	_te.encodeInto(s, b.subarray(p, p + byteLen));
	return p + byteLen;
}

function _readUtf8Slow(b, p, end, prefix) {
	let s = prefix;
	while (p < end) {
		const c0 = b[p++];
		if (c0 < 128) s += String.fromCharCode(c0);
		else if (c0 >= 192 && c0 < 224) {
			const c = ((c0 & 31) << 6) | (b[p++] & 63);
			s += String.fromCharCode(c);
		} else if (c0 >= 224 && c0 < 240) {
			const c = ((c0 & 15) << 12) | ((b[p++] & 63) << 6) | (b[p++] & 63);
			s += String.fromCharCode(c);
		} else {
			let c = ((c0 & 7) << 18) | ((b[p++] & 63) << 12) | ((b[p++] & 63) << 6) | (b[p++] & 63);
			c -= 65536;
			s += String.fromCharCode(55296 + (c >> 10), 56320 + (c & 1023));
		}
	}
	return s;
}

function _rUtf8(b, start, end) {
	const len = end - start;
	if (len === 0) return "";
	if (len > 48) {
		return b.utf8Slice ? b.utf8Slice(start, end) : _td.decode(b.subarray(start, end));
	}
	let s = "";
	let p = start;
	while (p + 8 <= end) {
		const c0 = b[p], c1 = b[p + 1], c2 = b[p + 2], c3 = b[p + 3];
		const c4 = b[p + 4], c5 = b[p + 5], c6 = b[p + 6], c7 = b[p + 7];
		if ((c0 | c1 | c2 | c3 | c4 | c5 | c6 | c7) & 128) return _readUtf8Slow(b, p, end, s);
		s += String.fromCharCode(c0, c1, c2, c3, c4, c5, c6, c7);
		p += 8;
	}
	while (p < end) {
		const c0 = b[p];
		if (c0 & 128) return _readUtf8Slow(b, p, end, s);
		s += String.fromCharCode(c0);
		p++;
	}
	return s;
}

// Reader cursor state for multi-byte varints and 64-bit reads without allocating Reader objects.
let _rPos = 0;

function _oob(pos, need, end) {
	return new RangeError("index out of range: " + pos + " + " + need + " > " + end);
}

function _rV32Slow(b, p, end) {
	if (p >= end) throw _oob(p, 1, end);
	let v = b[p] & 127;
	if (b[p++] < 128) { _rPos = p; return v >>> 0; }
	if (p >= end) throw _oob(p, 1, end);
	v |= (b[p] & 127) << 7;
	if (b[p++] < 128) { _rPos = p; return v >>> 0; }
	if (p >= end) throw _oob(p, 1, end);
	v |= (b[p] & 127) << 14;
	if (b[p++] < 128) { _rPos = p; return v >>> 0; }
	if (p >= end) throw _oob(p, 1, end);
	v |= (b[p] & 127) << 21;
	if (b[p++] < 128) { _rPos = p; return v >>> 0; }
	if (p >= end) throw _oob(p, 1, end);
	v |= (b[p] & 15) << 28;
	if (b[p++] < 128) { _rPos = p; return v >>> 0; }
	for (let i = 0; i < 5; i++) {
		if (p >= end) throw _oob(p, 1, end);
		if (b[p++] < 128) { _rPos = p; return v >>> 0; }
	}
	throw new Error("invalid varint encoding");
}

function _rV64(b, p, end, unsigned, zz) {
	let lo = 0, hi = 0, i = 0;
	for (; i < 4; i++) {
		if (p >= end) throw _oob(p, 1, end);
		const byte = b[p++];
		lo = (lo | ((byte & 127) << (i * 7))) >>> 0;
		if (byte < 128) {
			_rPos = p;
			if (zz) {
				const m = -(lo & 1);
				lo = ((lo >>> 1) ^ m) >>> 0;
				hi = m >>> 0;
			}
			return new Long(lo | 0, hi | 0, unsigned);
		}
	}
	if (p >= end) throw _oob(p, 1, end);
	const b4 = b[p++];
	lo = (lo | ((b4 & 127) << 28)) >>> 0;
	hi = ((b4 & 127) >> 4) >>> 0;
	if (b4 < 128) {
		_rPos = p;
		if (zz) {
			const m = -(lo & 1);
			lo = (((lo >>> 1) | (hi << 31)) ^ m) >>> 0;
			hi = ((hi >>> 1) ^ m) >>> 0;
		}
		return new Long(lo | 0, hi | 0, unsigned);
	}
	for (i = 0; i < 5; i++) {
		if (p >= end) throw _oob(p, 1, end);
		const byte = b[p++];
		hi = (hi | ((byte & 127) << (i * 7 + 3))) >>> 0;
		if (byte < 128) {
			_rPos = p;
			if (zz) {
				const m = -(lo & 1);
				lo = (((lo >>> 1) | (hi << 31)) ^ m) >>> 0;
				hi = ((hi >>> 1) ^ m) >>> 0;
			}
			return new Long(lo | 0, hi | 0, unsigned);
		}
	}
	throw new Error("invalid varint encoding");
}

function _rF32U(b, p, end) {
	if (p + 4 > end) throw _oob(p, 4, end);
	_rPos = p + 4;
	return (b[p] | (b[p + 1] << 8) | (b[p + 2] << 16) | (b[p + 3] << 24)) >>> 0;
}

function _rF64L(b, p, end, unsigned) {
	if (p + 8 > end) throw _oob(p, 8, end);
	const lo = (b[p] | (b[p + 1] << 8) | (b[p + 2] << 16) | (b[p + 3] << 24)) | 0;
	const hi = (b[p + 4] | (b[p + 5] << 8) | (b[p + 6] << 16) | (b[p + 7] << 24)) | 0;
	_rPos = p + 8;
	return new Long(lo, hi, unsigned);
}

function _rFloat(b, p, end) {
	if (p + 4 > end) throw _oob(p, 4, end);
	_f8[0] = b[p]; _f8[1] = b[p + 1]; _f8[2] = b[p + 2]; _f8[3] = b[p + 3];
	_rPos = p + 4;
	return _f32[0];
}

function _rDouble(b, p, end) {
	if (p + 8 > end) throw _oob(p, 8, end);
	_f8[0] = b[p]; _f8[1] = b[p + 1]; _f8[2] = b[p + 2]; _f8[3] = b[p + 3];
	_f8[4] = b[p + 4]; _f8[5] = b[p + 5]; _f8[6] = b[p + 6]; _f8[7] = b[p + 7];
	_rPos = p + 8;
	return _f64[0];
}

function _wF32(v, b, p) {
	b[p] = v & 255;
	b[p + 1] = (v >>> 8) & 255;
	b[p + 2] = (v >>> 16) & 255;
	b[p + 3] = (v >>> 24) & 255;
	return p + 4;
}

function _wFloat(v, b, p) {
	_f32[0] = v;
	b[p] = _f8[0]; b[p + 1] = _f8[1]; b[p + 2] = _f8[2]; b[p + 3] = _f8[3];
	return p + 4;
}

function _wDouble(v, b, p) {
	_f64[0] = v;
	b[p] = _f8[0]; b[p + 1] = _f8[1]; b[p + 2] = _f8[2]; b[p + 3] = _f8[3];
	b[p + 4] = _f8[4]; b[p + 5] = _f8[5]; b[p + 6] = _f8[6]; b[p + 7] = _f8[7];
	return p + 8;
}

function _skip(b, p, end, wt, depth) {
	if (depth > $util.recursionLimit) throw new Error("maximum nesting depth exceeded");
	switch (wt) {
		case 0:
			for (let i = 0; i < 10; i++) {
				if (p >= end) throw _oob(p, 1, end);
				if (b[p++] < 128) return p;
			}
			throw new Error("invalid varint encoding");
		case 1:
			if (p + 8 > end) throw _oob(p, 8, end);
			return p + 8;
		case 2: {
			let len;
			if (p < end && b[p] < 128) len = b[p++];
			else { len = _rV32Slow(b, p, end); p = _rPos; }
			if (p + len > end) throw _oob(p, len, end);
			return p + len;
		}
		case 3:
			for (;;) {
				let t;
				if (p < end && b[p] < 128) t = b[p++];
				else { t = _rV32Slow(b, p, end); p = _rPos; }
				const cwt = t & 7;
				if (cwt === 4) return p;
				p = _skip(b, p, end, cwt, depth + 1);
			}
		case 5:
			if (p + 4 > end) throw _oob(p, 4, end);
			return p + 4;
		default:
			throw new Error("invalid wire type " + wt + " at offset " + p);
	}
}

// Wire type per typeCode (0..17)
const _WT = [1, 5, 0, 0, 0, 0, 0, 0, 5, 5, 1, 1, 0, 2, 2, 0, 2, 2];

function _scalarSize(tc, v) {
	switch (tc) {
		case 0: case 10: case 11: return 8;
		case 1: case 8: case 9: return 4;
		case 2: case 15: return _i32Len(v);
		case 3: return _v32Len(v);
		case 4: return _v32Len(((v << 1) ^ (v >> 31)) >>> 0);
		case 5: case 6: return _v64Len(v, false);
		case 7: return _v64Len(v, true);
		case 12: return 1;
		case 13: {
			const n = _utf8Len(v);
			return _v32Len(n) + n;
		}
		case 14: {
			const n = typeof v === "string" ? $util.base64.length(v) : v.length >>> 0;
			return _v32Len(n) + n;
		}
	}
	return 0;
}

function _wScalar(tc, v, b, p) {
	switch (tc) {
		case 0: return _wDouble(v, b, p);
		case 1: return _wFloat(v, b, p);
		case 2: case 15: return _wI32(v, b, p);
		case 3: return _wV32(v, b, p);
		case 4: return _wV32(((v << 1) ^ (v >> 31)) >>> 0, b, p);
		case 5: case 6: return _wV64(v, b, p, false);
		case 7: return _wV64(v, b, p, true);
		case 8: case 9: return _wF32(v >>> 0, b, p);
		case 10: case 11:
			_toBits(v);
			p = _wF32(_tLo, b, p);
			return _wF32(_tHi, b, p);
		case 12:
			b[p++] = v ? 1 : 0;
			return p;
		case 13: {
			const n = _utf8Len(v);
			p = _wV32(n, b, p);
			return _wUtf8(v, b, p, n);
		}
		case 14: {
			if (typeof v === "string") {
				const n = $util.base64.length(v);
				p = _wV32(n, b, p);
				$util.base64.decode(v, b, p);
				return p + n;
			}
			const n = v.length >>> 0;
			p = _wV32(n, b, p);
			if (n) b.set(v, p);
			return p + n;
		}
	}
	return p;
}

function _rScalar(tc, b, p, end) {
	switch (tc) {
		case 0: return _rDouble(b, p, end);
		case 1: return _rFloat(b, p, end);
		case 2: case 15: {
			let v;
			if (p < end && b[p] < 128) { v = b[p++]; _rPos = p; }
			else v = _rV32Slow(b, p, end);
			return v | 0;
		}
		case 3: {
			if (p < end && b[p] < 128) { _rPos = p + 1; return b[p]; }
			return _rV32Slow(b, p, end);
		}
		case 4: {
			let v;
			if (p < end && b[p] < 128) { v = b[p++]; _rPos = p; }
			else v = _rV32Slow(b, p, end);
			return (v >>> 1) ^ -(v & 1);
		}
		case 5: return _rV64(b, p, end, false, false);
		case 6: return _rV64(b, p, end, true, false);
		case 7: return _rV64(b, p, end, false, true);
		case 8: return _rF32U(b, p, end);
		case 9: return _rF32U(b, p, end) | 0;
		case 10: return _rF64L(b, p, end, true);
		case 11: return _rF64L(b, p, end, false);
		case 12: {
			let v;
			if (p < end && b[p] < 128) { v = b[p++]; _rPos = p; return v !== 0; }
			v = _rV32Slow(b, p, end);
			return v !== 0;
		}
		case 13: {
			let len;
			if (p < end && b[p] < 128) len = b[p++];
			else { len = _rV32Slow(b, p, end); p = _rPos; }
			const e = p + len;
			if (e > end) throw _oob(p, len, end);
			_rPos = e;
			return _rUtf8(b, p, e);
		}
		case 14: {
			let len;
			if (p < end && b[p] < 128) len = b[p++];
			else { len = _rV32Slow(b, p, end); p = _rPos; }
			const e = p + len;
			if (e > end) throw _oob(p, len, end);
			_rPos = e;
			return len === 0 ? (b.subarray ? b.subarray(p, p) : emptyBytes) : b.subarray(p, e);
		}
	}
}

// --- Enum & Lazy Namespace Builders ---
function $E(pairs) {
	const byId = {};
	const values = Object.create(byId);
	for (let i = 0; i < pairs.length; i += 2) {
		const k = pairs[i], v = pairs[i + 1];
		values[byId[v] = k] = v;
	}
	return values;
}

function $lazy(target, name, factory) {
	Object.defineProperty(target, name, {
		enumerable: true,
		configurable: true,
		get() {
			const val = factory();
			Object.defineProperty(target, name, {
				value: val,
				enumerable: true,
				writable: true,
				configurable: true
			});
			return val;
		}
	});
}

// Resolve a dotted type path like "proto.Message.ImageMessage" from $root.
function _resolve(path) {
	let cur = $root;
	let start = 0;
	for (;;) {
		const dot = path.indexOf(".", start);
		if (dot === -1) return cur[path.slice(start)];
		cur = cur[path.slice(start, dot)];
		start = dot + 1;
	}
}

// Field descriptor: [id, name, typeCode, flags, typeRef?, mapKeyTypeCode?]
// Compiled field object: { id, name, tc, flags, tag, tagLen, ref, _cls, kt, ord }
function _compileFields(rawFields) {
	const fields = new Array(rawFields.length);
	const byName = Object.create(null);
	const byId = Object.create(null);
	const repeated = [];
	const maps = [];
	for (let i = 0; i < rawFields.length; i++) {
		const r = rawFields[i];
		const id = r[0], name = r[1], tc = r[2], flags = r[3];
		const isRep = (flags & 1) !== 0;
		const isPacked = (flags & 2) !== 0;
		const wt = isPacked ? 2 : _WT[tc];
		const tag = ((id << 3) | wt) >>> 0;
		const f = {
			id,
			name,
			tc,
			flags,
			tag,
			tagLen: _v32Len(tag),
			ref: r[4] || null,
			_cls: null,
			kt: r[5] || 0,
			ord: i
		};
		fields[i] = f;
		byName[name] = f;
		byId[id] = f;
		if (isRep) repeated.push(name);
		else if (tc === 17) maps.push(name);
	}
	return { fields, byName, byId, repeated, maps };
}

function _getCls(f) {
	return f._cls || (f._cls = _resolve(f.ref));
}

function _fieldSize(f, v, depth) {
	const tc = f.tc;
	const flags = f.flags;
	if (flags & 1) {
		const len = v.length;
		if (!len) return 0;
		if (flags & 2) {
			const slot = _szPush();
			let inner = 0;
			for (let i = 0; i < len; i++) inner += _scalarSize(tc, v[i]);
			_sz[slot] = inner;
			return f.tagLen + _v32Len(inner) + inner;
		}
		let total = 0;
		if (tc === 16) {
			const cls = _getCls(f);
			for (let i = 0; i < len; i++) {
				const slot = _szPush();
				const sl = cls._size(v[i], depth + 1);
				_sz[slot] = sl;
				total += f.tagLen + _v32Len(sl) + sl;
			}
		} else {
			for (let i = 0; i < len; i++) total += f.tagLen + _scalarSize(tc, v[i]);
		}
		return total;
	}
	if (tc === 16) {
		const slot = _szPush();
		const sl = _getCls(f)._size(v, depth + 1);
		_sz[slot] = sl;
		return f.tagLen + _v32Len(sl) + sl;
	}
	if (tc === 17) {
		const ks = Object.keys(v);
		let total = 0;
		const vtc = f.kt >> 8;
		const ktc = f.kt & 255;
		const vcls = vtc === 16 ? _getCls(f) : null;
		for (let i = 0; i < ks.length; i++) {
			const k = ks[i];
			const kv = ktc === 13 ? k : Number(k);
			const mv = v[k];
			const slot = _szPush();
			let entryLen = 1 + _scalarSize(ktc, kv);
			if (vtc === 16) {
				const vslot = _szPush();
				const sl = vcls._size(mv, depth + 1);
				_sz[vslot] = sl;
				entryLen += 1 + _v32Len(sl) + sl;
			} else {
				entryLen += 1 + _scalarSize(vtc, mv);
			}
			_sz[slot] = entryLen;
			total += f.tagLen + _v32Len(entryLen) + entryLen;
		}
		return total;
	}
	return f.tagLen + _scalarSize(tc, v);
}

function _wField(f, v, b, p) {
	const tc = f.tc;
	const flags = f.flags;
	if (flags & 1) {
		const len = v.length;
		if (!len) return p;
		if (flags & 2) {
			const inner = _sz[_szPos++];
			p = _wV32(f.tag, b, p);
			p = _wV32(inner, b, p);
			for (let i = 0; i < len; i++) p = _wScalar(tc, v[i], b, p);
			return p;
		}
		if (tc === 16) {
			const cls = _getCls(f);
			for (let i = 0; i < len; i++) {
				const sl = _sz[_szPos++];
				p = _wV32(f.tag, b, p);
				p = _wV32(sl, b, p);
				p = cls._write(v[i], b, p);
			}
		} else {
			for (let i = 0; i < len; i++) {
				p = _wV32(f.tag, b, p);
				p = _wScalar(tc, v[i], b, p);
			}
		}
		return p;
	}
	if (tc === 16) {
		const sl = _sz[_szPos++];
		p = _wV32(f.tag, b, p);
		p = _wV32(sl, b, p);
		return _getCls(f)._write(v, b, p);
	}
	if (tc === 17) {
		const ks = Object.keys(v);
		const vtc = f.kt >> 8;
		const ktc = f.kt & 255;
		const kTag = (1 << 3) | _WT[ktc];
		const vTag = (2 << 3) | _WT[vtc];
		const vcls = vtc === 16 ? _getCls(f) : null;
		for (let i = 0; i < ks.length; i++) {
			const k = ks[i];
			const kv = ktc === 13 ? k : Number(k);
			const mv = v[k];
			const entryLen = _sz[_szPos++];
			p = _wV32(f.tag, b, p);
			p = _wV32(entryLen, b, p);
			b[p++] = kTag;
			p = _wScalar(ktc, kv, b, p);
			b[p++] = vTag;
			if (vtc === 16) {
				const sl = _sz[_szPos++];
				p = _wV32(sl, b, p);
				p = vcls._write(mv, b, p);
			} else {
				p = _wScalar(vtc, mv, b, p);
			}
		}
		return p;
	}
	p = _wV32(f.tag, b, p);
	return _wScalar(tc, v, b, p);
}

// Sparse own-key collector (ascending field-number order, zero allocation for 0, 1, or 2 keys).
function _sizeSparse(m, byName, depth) {
	let f0 = null, f1 = null, list = null;
	for (const k in m) {
		const f = byName[k];
		if (f === undefined || m[k] == null || !hasOwn.call(m, k)) continue;
		if (f0 === null) f0 = f;
		else if (f1 === null) f1 = f;
		else {
			if (list === null) list = [f0, f1, f];
			else list.push(f);
		}
	}
	if (f0 === null) return 0;
	if (f1 === null) return _fieldSize(f0, m[f0.name], depth);
	if (list === null) {
		if (f0.ord > f1.ord) { const t = f0; f0 = f1; f1 = t; }
		return _fieldSize(f0, m[f0.name], depth) + _fieldSize(f1, m[f1.name], depth);
	}
	// Check if already sorted by ord
	let sorted = true;
	for (let i = 1; i < list.length; i++) {
		if (list[i - 1].ord > list[i].ord) { sorted = false; break; }
	}
	if (!sorted) list.sort((a, b) => a.ord - b.ord);
	let total = 0;
	for (let i = 0; i < list.length; i++) {
		const f = list[i];
		total += _fieldSize(f, m[f.name], depth);
	}
	return total;
}

function _writeSparse(m, byName, b, p) {
	let f0 = null, f1 = null, list = null;
	for (const k in m) {
		const f = byName[k];
		if (f === undefined || m[k] == null || !hasOwn.call(m, k)) continue;
		if (f0 === null) f0 = f;
		else if (f1 === null) f1 = f;
		else {
			if (list === null) list = [f0, f1, f];
			else list.push(f);
		}
	}
	if (f0 === null) return p;
	if (f1 === null) return _wField(f0, m[f0.name], b, p);
	if (list === null) {
		if (f0.ord > f1.ord) { const t = f0; f0 = f1; f1 = t; }
		p = _wField(f0, m[f0.name], b, p);
		return _wField(f1, m[f1.name], b, p);
	}
	let sorted = true;
	for (let i = 1; i < list.length; i++) {
		if (list[i - 1].ord > list[i].ord) { sorted = false; break; }
	}
	if (!sorted) list.sort((a, b) => a.ord - b.ord);
	for (let i = 0; i < list.length; i++) {
		const f = list[i];
		p = _wField(f, m[f.name], b, p);
	}
	return p;
}

function _convertFromObj(f, v, depth) {
	const tc = f.tc;
	switch (tc) {
		case 0: case 1: return Number(v);
		case 2: return v | 0;
		case 3: case 8: return v >>> 0;
		case 4: case 9: return v | 0;
		case 5: case 7: case 11:
			return typeof v === "string" ? Long.fromString(v, false) : typeof v === "number" ? Long.fromNumber(v, false) : Long.fromValue(v, false);
		case 6: case 10:
			return typeof v === "string" ? Long.fromString(v, true) : typeof v === "number" ? Long.fromNumber(v, true) : Long.fromValue(v, true);
		case 12: return Boolean(v);
		case 13: return String(v);
		case 14:
			if (typeof v === "string") {
				const out = $util.newBuffer($util.base64.length(v));
				$util.base64.decode(v, out, 0);
				return out;
			}
			return v.length ? v : emptyBytes;
		case 15: {
			if (typeof v === "string") {
				const en = _getCls(f);
				return en[v] !== undefined ? en[v] : 0;
			}
			return v | 0;
		}
		case 16: {
			if (!$util.isObject(v)) throw TypeError("." + f.ref + ": object expected");
			return _getCls(f).fromObject(v, depth + 1);
		}
	}
	return v;
}

function _convertToObj(f, v, o, depth) {
	const tc = f.tc;
	switch (tc) {
		case 0: case 1:
			return o.json && !isFinite(v) ? String(v) : v;
		case 5: case 7: case 11:
			return o.longs === String ? longToString(v) : o.longs === Number ? longToNumber(v) : o.longs === BigInt ? longToBigInt(v) : v;
		case 6: case 10:
			return o.longs === String ? longToString(v, true) : o.longs === Number ? longToNumber(v, true) : o.longs === BigInt ? longToBigInt(v, true) : v;
		case 14:
			return o.bytes === String ? $util.base64.encode(v, 0, v.length) : o.bytes === Array ? Array.prototype.slice.call(v) : v;
		case 15:
			return o.enums === String ? (_getCls(f)[v] === undefined ? v : _getCls(f)[v]) : v;
		case 16:
			return _getCls(f).toObject(v, o, depth + 1);
	}
	return v;
}

function _defaultFor(f) {
	if (f.flags & 1) return emptyArray;
	if (f.tc === 17) return emptyObject;
	if (f.flags & 4) return null;
	switch (f.tc) {
		case 0: case 1: case 2: case 3: case 4: case 8: case 9: return 0;
		case 5: case 7: case 11: return Long.ZERO;
		case 6: case 10: return Long.UZERO;
		case 12: return false;
		case 13: return "";
		case 14: return emptyBytes;
		case 15: return 0;
		case 16: return null;
	}
	return null;
}

// Build a Message class from a compact schema descriptor.
function $M(fullName, rawFields, oneofs, nestedFn, specialized) {
	const { fields, byName, byId, repeated, maps } = _compileFields(rawFields);
	const hasRep = repeated.length > 0;
	const hasMap = maps.length > 0;
	const sparse = fields.length > 8;

	function Msg(p) {
		if (hasRep) for (let i = 0; i < repeated.length; i++) this[repeated[i]] = [];
		if (hasMap) for (let i = 0; i < maps.length; i++) this[maps[i]] = {};
		if (p) {
			for (let ks = Object.keys(p), i = 0; i < ks.length; ++i) {
				const k = ks[i];
				if (p[k] != null && k !== "__proto__") this[k] = p[k];
			}
		}
	}

	// Internal zero-init constructor for decode (avoids allocating unused empty arrays!)
	function RawMsg() {}
	RawMsg.prototype = Msg.prototype;

	for (let i = 0; i < fields.length; i++) {
		const f = fields[i];
		Object.defineProperty(Msg.prototype, f.name, {
			value: _defaultFor(f),
			writable: true,
			configurable: true,
			enumerable: false
		});
	}

	if (oneofs) {
		for (let i = 0; i < oneofs.length; i += 2) {
			const oname = oneofs[i];
			const ofields = oneofs[i + 1];
			Object.defineProperty(Msg.prototype, oname, {
				get: $util.oneOfGetter(ofields),
				set: $util.oneOfSetter(ofields)
			});
		}
	}

	Msg.create = function create(properties) {
		return new Msg(properties);
	};

	Msg._size = (specialized && specialized.size) || function _size(m, depth) {
		if (depth > $util.recursionLimit) throw Error("max depth exceeded");
		if (sparse) return _sizeSparse(m, byName, depth);
		let total = 0;
		for (let i = 0; i < fields.length; i++) {
			const f = fields[i];
			const v = m[f.name];
			if (v != null && hasOwn.call(m, f.name)) total += _fieldSize(f, v, depth);
		}
		return total;
	};

	Msg._write = (specialized && specialized.write) || function _write(m, b, p) {
		if (sparse) return _writeSparse(m, byName, b, p);
		for (let i = 0; i < fields.length; i++) {
			const f = fields[i];
			const v = m[f.name];
			if (v != null && hasOwn.call(m, f.name)) p = _wField(f, v, b, p);
		}
		return p;
	};

	Msg.encode = (specialized && specialized.encode) || function encode(m, w, q) {
		const depth = q === undefined ? 0 : q;
		if (depth > $util.recursionLimit) throw Error("max depth exceeded");
		const savedLen = _szLen;
		const savedPos = _szPos;
		let out;
		try {
			_szPos = savedLen;
			const len = Msg._size(m, depth);
			out = new Uint8Array(len);
			if (len > 0) Msg._write(m, out, 0);
		} finally {
			_szLen = savedLen;
			_szPos = savedPos;
		}
		if (w !== undefined) {
			if (out.length) {
				if (w.raw) w.raw(out);
				else w._push(_writeRawBytes, out.length, out);
			}
			return w;
		}
		return new Encoded(out);
	};

	Msg._decode = (specialized && specialized.decode) || function _decode(b, p, end, depth) {
		if (depth > $util.recursionLimit) throw Error("maximum nesting depth exceeded");
		const m = new RawMsg();
		while (p < end) {
			let tag;
			if (b[p] < 128) tag = b[p++];
			else { tag = _rV32Slow(b, p, end); p = _rPos; }
			const f = byId[tag >>> 3];
			if (f === undefined) {
				p = _skip(b, p, end, tag & 7, depth);
				continue;
			}
			const tc = f.tc;
			const flags = f.flags;
			if (flags & 1) {
				let arr = m[f.name];
				if (arr === emptyArray) arr = m[f.name] = [];
				if (tc !== 13 && tc !== 14 && tc !== 16 && (tag & 7) === 2) {
					let plen;
					if (p < end && b[p] < 128) plen = b[p++];
					else { plen = _rV32Slow(b, p, end); p = _rPos; }
					const pe = p + plen;
					if (pe > end) throw _oob(p, plen, end);
					while (p < pe) {
						arr.push(_rScalar(tc, b, p, pe));
						p = _rPos;
					}
					if (p !== pe) throw _oob(p, 0, pe);
				} else if (tc === 16) {
					let slen;
					if (p < end && b[p] < 128) slen = b[p++];
					else { slen = _rV32Slow(b, p, end); p = _rPos; }
					const se = p + slen;
					if (se > end) throw _oob(p, slen, end);
					arr.push(_getCls(f)._decode(b, p, se, depth + 1));
					p = se;
				} else {
					arr.push(_rScalar(tc, b, p, end));
					p = _rPos;
				}
			} else if (tc === 16) {
				let slen;
				if (p < end && b[p] < 128) slen = b[p++];
				else { slen = _rV32Slow(b, p, end); p = _rPos; }
				const se = p + slen;
				if (se > end) throw _oob(p, slen, end);
				m[f.name] = _getCls(f)._decode(b, p, se, depth + 1);
				p = se;
			} else if (tc === 17) {
				let map = m[f.name];
				if (map === emptyObject) map = m[f.name] = {};
				let elen;
				if (p < end && b[p] < 128) elen = b[p++];
				else { elen = _rV32Slow(b, p, end); p = _rPos; }
				const ee = p + elen;
				if (ee > end) throw _oob(p, elen, end);
				const vtc = f.kt >> 8;
				const ktc = f.kt & 255;
				let mk = ktc === 13 ? "" : 0;
				let mv = vtc === 13 ? "" : vtc === 16 ? null : 0;
				while (p < ee) {
					let et;
					if (b[p] < 128) et = b[p++];
					else { et = _rV32Slow(b, p, ee); p = _rPos; }
					const eid = et >>> 3;
					if (eid === 1) {
						mk = _rScalar(ktc, b, p, ee);
						p = _rPos;
					} else if (eid === 2) {
						if (vtc === 16) {
							let vlen;
							if (p < ee && b[p] < 128) vlen = b[p++];
							else { vlen = _rV32Slow(b, p, ee); p = _rPos; }
							const ve = p + vlen;
							if (ve > ee) throw _oob(p, vlen, ee);
							mv = _getCls(f)._decode(b, p, ve, depth + 1);
							p = ve;
						} else {
							mv = _rScalar(vtc, b, p, ee);
							p = _rPos;
						}
					} else {
						p = _skip(b, p, ee, et & 7, depth + 1);
					}
				}
				if (mk !== "__proto__") map[mk] = mv;
				p = ee;
			} else {
				m[f.name] = _rScalar(tc, b, p, end);
				p = _rPos;
			}
		}
		if (p !== end) throw _oob(p, 0, end);
		return m;
	};

	Msg.decode = function decode(r, l, e, n) {
		const depth = n === undefined ? 0 : n;
		if (r instanceof Uint8Array) {
			const end = l === undefined ? r.length : l;
			if (end > r.length) throw _oob(0, end, r.length);
			return Msg._decode(r, 0, end, depth);
		}
		if (r && r.buf instanceof Uint8Array) {
			const start = r.pos;
			const end = l === undefined ? r.len : start + l;
			if (end > r.len) throw _oob(start, end - start, r.len);
			const res = Msg._decode(r.buf, start, end, depth);
			r.pos = end;
			return res;
		}
		if (Array.isArray(r)) {
			const b = Uint8Array.from(r);
			const end = l === undefined ? b.length : l;
			if (end > b.length) throw _oob(0, end, b.length);
			return Msg._decode(b, 0, end, depth);
		}
		throw Error("illegal buffer");
	};

	Msg.fromObject = function fromObject(d, n) {
		if (d instanceof Msg) return d;
		if (!$util.isObject(d)) throw TypeError("." + fullName + ": object expected");
		const depth = n === undefined ? 0 : n;
		if (depth > $util.recursionLimit) throw Error("maximum nesting depth exceeded");
		const m = new Msg();
		for (const k in d) {
			if (k === "__proto__") continue;
			const f = byName[k];
			if (f === undefined) continue;
			const v = d[k];
			if (v == null) continue;
			if (f.flags & 1) {
				if (!Array.isArray(v)) throw TypeError("." + fullName + "." + k + ": array expected");
				const arr = (m[k] = new Array(v.length));
				for (let i = 0; i < v.length; i++) arr[i] = _convertFromObj(f, v[i], depth);
			} else if (f.tc === 17) {
				if (!$util.isObject(v)) throw TypeError("." + fullName + "." + k + ": object expected");
				const map = (m[k] = {});
				const vtc = f.kt >> 8;
				const vf = { tc: vtc, ref: f.ref, _cls: f._cls };
				for (const mk in v) {
					if (mk !== "__proto__" && hasOwn.call(v, mk)) {
						map[mk] = _convertFromObj(vf, v[mk], depth);
					}
				}
			} else {
				m[k] = _convertFromObj(f, v, depth);
			}
		}
		return m;
	};

	Msg.toObject = function toObject(m, o, q) {
		if (!o) o = {};
		const depth = q === undefined ? 0 : q;
		if (depth > $util.recursionLimit) throw Error("maximum nesting depth exceeded");
		const d = {};
		if (o.arrays || o.defaults) {
			for (let i = 0; i < repeated.length; i++) d[repeated[i]] = [];
		}
		if (o.objects || o.defaults) {
			for (let i = 0; i < maps.length; i++) d[maps[i]] = {};
		}
		if (o.defaults) {
			for (let i = 0; i < fields.length; i++) {
				const f = fields[i];
				if ((f.flags & 1) || f.tc === 17 || (f.flags & 4)) continue;
				const def = _defaultFor(f);
				d[f.name] = _convertToObj(f, def, o, depth);
			}
		}
		if (m) {
			for (const k in m) {
				const f = byName[k];
				if (f === undefined || !hasOwn.call(m, k)) continue;
				const v = m[k];
				if (v == null) continue;
				if (f.flags & 1) {
					if (v.length) {
						const arr = new Array(v.length);
						for (let i = 0; i < v.length; i++) arr[i] = _convertToObj(f, v[i], o, depth);
						d[k] = arr;
					}
				} else if (f.tc === 17) {
					const ks = Object.keys(v);
					if (ks.length) {
						const map = {};
						const vtc = f.kt >> 8;
						const vf = { tc: vtc, ref: f.ref, _cls: f._cls };
						for (let i = 0; i < ks.length; i++) {
							const mk = ks[i];
							map[mk] = _convertToObj(vf, v[mk], o, depth);
						}
						d[k] = map;
					}
				} else {
					d[k] = _convertToObj(f, v, o, depth);
				}
			}
		}
		if (o.oneofs && oneofs) {
			for (let i = 0; i < oneofs.length; i += 2) {
				const oname = oneofs[i];
				const ofields = oneofs[i + 1];
				for (let j = 0; j < ofields.length; j++) {
					if (d[ofields[j]] !== undefined) {
						d[oname] = ofields[j];
						break;
					}
				}
			}
		}
		return d;
	};

	Msg.prototype.toJSON = function toJSON() {
		return Msg.toObject(this, $util.toJSONOptions);
	};

	Msg.getTypeUrl = function getTypeUrl(typeUrlPrefix) {
		if (typeUrlPrefix === undefined) typeUrlPrefix = "type.googleapis.com";
		return typeUrlPrefix + "/" + fullName;
	};

	Msg._Raw = RawMsg;

	if (nestedFn) nestedFn(Msg);
	return Msg;
}
