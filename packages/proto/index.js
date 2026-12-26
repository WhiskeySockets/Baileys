/*eslint-disable*/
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

export const proto = ($root.proto = {});
$lazy(proto,"ACP2Setting",()=>$M("proto.ACP2Setting",[[1,"enabled",12,4],[2,"trigger",15,4,"proto.LimitSharing.TriggerType"],[3,"settingTimestamp",5,4],[4,"initiatedByMe",12,4]],0,0));
$lazy(proto,"ADVDeviceIdentity",()=>$M("proto.ADVDeviceIdentity",[[1,"rawId",3,4],[2,"timestamp",6,4],[3,"keyIndex",3,4],[4,"accountType",15,4,"proto.ADVEncryptionType"],[5,"deviceType",15,4,"proto.ADVEncryptionType"]],0,0));
$lazy(proto,"ADVEncryptionType",()=>$E(["E2EE",0,"HOSTED",1,"NON_E2EE",2]));
$lazy(proto,"ADVKeyIndexList",()=>$M("proto.ADVKeyIndexList",[[1,"rawId",3,4],[2,"timestamp",6,4],[3,"currentIndex",3,4],[4,"validIndexes",3,3],[5,"accountType",15,4,"proto.ADVEncryptionType"]],0,0));
$lazy(proto,"ADVSignedDeviceIdentity",()=>$M("proto.ADVSignedDeviceIdentity",[[1,"details",14,4],[2,"accountSignatureKey",14,4],[3,"accountSignature",14,4],[4,"deviceSignature",14,4]],0,0));
$lazy(proto,"ADVSignedDeviceIdentityHMAC",()=>$M("proto.ADVSignedDeviceIdentityHMAC",[[1,"details",14,4],[2,"hmac",14,4],[3,"accountType",15,4,"proto.ADVEncryptionType"]],0,0));
$lazy(proto,"ADVSignedKeyIndexList",()=>$M("proto.ADVSignedKeyIndexList",[[1,"details",14,4],[2,"accountSignature",14,4],[3,"accountSignatureKey",14,4]],0,0));
$lazy(proto,"AIHomeState",()=>$M("proto.AIHomeState",[[1,"lastFetchTime",5,4],[2,"capabilityOptions",16,1,"proto.AIHomeState.AIHomeOption"],[3,"conversationOptions",16,1,"proto.AIHomeState.AIHomeOption"]],0,C=>{$lazy(C,"AIHomeOption",()=>$M("proto.AIHomeState.AIHomeOption",[[1,"type",15,4,"proto.AIHomeState.AIHomeOption.AIHomeActionType"],[2,"title",13,4],[3,"promptText",13,4],[4,"sessionId",13,4],[5,"imageWdsIdentifier",13,4],[6,"imageTintColor",13,4],[7,"imageBackgroundColor",13,4],[8,"cardTypeId",13,4]],0,C=>{$lazy(C,"AIHomeActionType",()=>$E(["PROMPT",0,"CREATE_IMAGE",1,"ANIMATE_PHOTO",2,"ANALYZE_FILE",3,"COLLABORATE",4,"OPEN_GREETING_CARD",5]));}));}));
$lazy(proto,"AIMediaCollectionMessage",()=>$M("proto.AIMediaCollectionMessage",[[1,"collectionId",13,4],[2,"expectedMediaCount",3,4],[3,"hasGlobalCaption",12,4]],0,0));
$lazy(proto,"AIMediaCollectionMetadata",()=>$M("proto.AIMediaCollectionMetadata",[[1,"collectionId",13,4],[2,"uploadOrderIndex",3,4]],0,0));
$lazy(proto,"AIMetadataOperation",()=>$M("proto.AIMetadataOperation",[[1,"hatchMetadataSync",16,4,"proto.HatchMetadataSync"],[2,"bizAiMetadataSync",16,4,"proto.BizAIMetadataSync"]],0,0));
$lazy(proto,"AIProvenance",()=>$M("proto.AIProvenance",[[1,"c2PaMetadata",16,4,"proto.AIProvenance.Metadata"],[2,"iptcMetadata",16,4,"proto.AIProvenance.Metadata"]],0,C=>{$lazy(C,"Metadata",()=>$M("proto.AIProvenance.Metadata",[[1,"createdWithGenAi",12,4],[2,"editedWithGenAi",12,4]],0,0));}));
$lazy(proto,"AIQueryFanout",()=>$M("proto.AIQueryFanout",[[1,"messageKey",16,4,"proto.MessageKey"],[2,"message",16,4,"proto.Message"],[3,"timestamp",5,4]],0,0));
$lazy(proto,"AIRegenerateMetadata",()=>$M("proto.AIRegenerateMetadata",[[1,"messageKey",16,4,"proto.MessageKey"],[2,"responseTimestampMs",5,4]],0,0));
$lazy(proto,"AIRichResponseCodeMetadata",()=>$M("proto.AIRichResponseCodeMetadata",[[1,"codeLanguage",13,4],[2,"codeBlocks",16,1,"proto.AIRichResponseCodeMetadata.AIRichResponseCodeBlock"]],0,C=>{$lazy(C,"AIRichResponseCodeBlock",()=>$M("proto.AIRichResponseCodeMetadata.AIRichResponseCodeBlock",[[1,"highlightType",15,4,"proto.AIRichResponseCodeMetadata.AIRichResponseCodeHighlightType"],[2,"codeContent",13,4]],0,0));$lazy(C,"AIRichResponseCodeHighlightType",()=>$E(["AI_RICH_RESPONSE_CODE_HIGHLIGHT_DEFAULT",0,"AI_RICH_RESPONSE_CODE_HIGHLIGHT_KEYWORD",1,"AI_RICH_RESPONSE_CODE_HIGHLIGHT_METHOD",2,"AI_RICH_RESPONSE_CODE_HIGHLIGHT_STRING",3,"AI_RICH_RESPONSE_CODE_HIGHLIGHT_NUMBER",4,"AI_RICH_RESPONSE_CODE_HIGHLIGHT_COMMENT",5]));}));
$lazy(proto,"AIRichResponseContentItemsMetadata",()=>$M("proto.AIRichResponseContentItemsMetadata",[[1,"itemsMetadata",16,1,"proto.AIRichResponseContentItemsMetadata.AIRichResponseContentItemMetadata"],[2,"contentType",15,4,"proto.AIRichResponseContentItemsMetadata.ContentType"]],0,C=>{$lazy(C,"AIRichResponseContentItemMetadata",()=>$M("proto.AIRichResponseContentItemsMetadata.AIRichResponseContentItemMetadata",[[1,"reelItem",16,0,"proto.AIRichResponseContentItemsMetadata.AIRichResponseReelItem"]],["aiRichResponseContentItem",["reelItem"]],0));$lazy(C,"AIRichResponseReelItem",()=>$M("proto.AIRichResponseContentItemsMetadata.AIRichResponseReelItem",[[1,"title",13,4],[2,"profileIconUrl",13,4],[3,"thumbnailUrl",13,4],[4,"videoUrl",13,4]],0,0));$lazy(C,"ContentType",()=>$E(["DEFAULT",0,"CAROUSEL",1]));}));
$lazy(proto,"AIRichResponseDynamicMetadata",()=>$M("proto.AIRichResponseDynamicMetadata",[[1,"type",15,4,"proto.AIRichResponseDynamicMetadata.AIRichResponseDynamicMetadataType"],[2,"version",6,4],[3,"url",13,4],[4,"loopCount",3,4]],0,C=>{$lazy(C,"AIRichResponseDynamicMetadataType",()=>$E(["AI_RICH_RESPONSE_DYNAMIC_METADATA_TYPE_UNKNOWN",0,"AI_RICH_RESPONSE_DYNAMIC_METADATA_TYPE_IMAGE",1,"AI_RICH_RESPONSE_DYNAMIC_METADATA_TYPE_GIF",2]));}));
$lazy(proto,"AIRichResponseGridImageMetadata",()=>$M("proto.AIRichResponseGridImageMetadata",[[1,"gridImageUrl",16,4,"proto.AIRichResponseImageURL"],[2,"imageUrls",16,1,"proto.AIRichResponseImageURL"]],0,0));
$lazy(proto,"AIRichResponseImageURL",()=>$M("proto.AIRichResponseImageURL",[[1,"imagePreviewUrl",13,4],[2,"imageHighResUrl",13,4],[3,"sourceUrl",13,4]],0,0));
$lazy(proto,"AIRichResponseInlineImageMetadata",()=>$M("proto.AIRichResponseInlineImageMetadata",[[1,"imageUrl",16,4,"proto.AIRichResponseImageURL"],[2,"imageText",13,4],[3,"alignment",15,4,"proto.AIRichResponseInlineImageMetadata.AIRichResponseImageAlignment"],[4,"tapLinkUrl",13,4]],0,C=>{$lazy(C,"AIRichResponseImageAlignment",()=>$E(["AI_RICH_RESPONSE_IMAGE_LAYOUT_LEADING_ALIGNED",0,"AI_RICH_RESPONSE_IMAGE_LAYOUT_TRAILING_ALIGNED",1,"AI_RICH_RESPONSE_IMAGE_LAYOUT_CENTER_ALIGNED",2]));}));
$lazy(proto,"AIRichResponseLatexMetadata",()=>$M("proto.AIRichResponseLatexMetadata",[[1,"text",13,4],[2,"expressions",16,1,"proto.AIRichResponseLatexMetadata.AIRichResponseLatexExpression"]],0,C=>{$lazy(C,"AIRichResponseLatexExpression",()=>$M("proto.AIRichResponseLatexMetadata.AIRichResponseLatexExpression",[[1,"latexExpression",13,4],[2,"url",13,4],[3,"width",0,4],[4,"height",0,4],[5,"fontHeight",0,4],[6,"imageTopPadding",0,4],[7,"imageLeadingPadding",0,4],[8,"imageBottomPadding",0,4],[9,"imageTrailingPadding",0,4]],0,0));}));
$lazy(proto,"AIRichResponseMapMetadata",()=>$M("proto.AIRichResponseMapMetadata",[[1,"centerLatitude",0,4],[2,"centerLongitude",0,4],[3,"latitudeDelta",0,4],[4,"longitudeDelta",0,4],[5,"annotations",16,1,"proto.AIRichResponseMapMetadata.AIRichResponseMapAnnotation"],[6,"showInfoList",12,4]],0,C=>{$lazy(C,"AIRichResponseMapAnnotation",()=>$M("proto.AIRichResponseMapMetadata.AIRichResponseMapAnnotation",[[1,"annotationNumber",3,4],[2,"latitude",0,4],[3,"longitude",0,4],[4,"title",13,4],[5,"body",13,4]],0,0));}));
$lazy(proto,"AIRichResponseMessage",()=>$M("proto.AIRichResponseMessage",[[1,"messageType",15,4,"proto.AIRichResponseMessageType"],[2,"submessages",16,1,"proto.AIRichResponseSubMessage"],[3,"unifiedResponse",16,4,"proto.AIRichResponseUnifiedResponse"],[4,"contextInfo",16,4,"proto.ContextInfo"],[5,"originalRecipientMetadata",16,4,"proto.AIRichResponseUnifiedResponse"]],0,0));
$lazy(proto,"AIRichResponseMessageType",()=>$E(["AI_RICH_RESPONSE_TYPE_UNKNOWN",0,"AI_RICH_RESPONSE_TYPE_STANDARD",1]));
$lazy(proto,"AIRichResponseSubMessage",()=>$M("proto.AIRichResponseSubMessage",[[1,"messageType",15,4,"proto.AIRichResponseSubMessageType"],[2,"gridImageMetadata",16,4,"proto.AIRichResponseGridImageMetadata"],[3,"messageText",13,4],[4,"imageMetadata",16,4,"proto.AIRichResponseInlineImageMetadata"],[5,"codeMetadata",16,4,"proto.AIRichResponseCodeMetadata"],[6,"tableMetadata",16,4,"proto.AIRichResponseTableMetadata"],[7,"dynamicMetadata",16,4,"proto.AIRichResponseDynamicMetadata"],[8,"latexMetadata",16,4,"proto.AIRichResponseLatexMetadata"],[9,"mapMetadata",16,4,"proto.AIRichResponseMapMetadata"],[10,"contentItemsMetadata",16,4,"proto.AIRichResponseContentItemsMetadata"]],0,0));
$lazy(proto,"AIRichResponseSubMessageType",()=>$E(["AI_RICH_RESPONSE_UNKNOWN",0,"AI_RICH_RESPONSE_GRID_IMAGE",1,"AI_RICH_RESPONSE_TEXT",2,"AI_RICH_RESPONSE_INLINE_IMAGE",3,"AI_RICH_RESPONSE_TABLE",4,"AI_RICH_RESPONSE_CODE",5,"AI_RICH_RESPONSE_DYNAMIC",6,"AI_RICH_RESPONSE_MAP",7,"AI_RICH_RESPONSE_LATEX",8,"AI_RICH_RESPONSE_CONTENT_ITEMS",9]));
$lazy(proto,"AIRichResponseTableMetadata",()=>$M("proto.AIRichResponseTableMetadata",[[1,"rows",16,1,"proto.AIRichResponseTableMetadata.AIRichResponseTableRow"],[2,"title",13,4]],0,C=>{$lazy(C,"AIRichResponseTableRow",()=>$M("proto.AIRichResponseTableMetadata.AIRichResponseTableRow",[[1,"items",13,1],[2,"isHeading",12,4]],0,0));}));
$lazy(proto,"AIRichResponseUnifiedResponse",()=>$M("proto.AIRichResponseUnifiedResponse",[[1,"data",14,4],[2,"gzipData",14,4]],0,0));
$lazy(proto,"AISubscriptionRequestType",()=>$E(["UNSPECIFIED",0,"THINK_HARD",1,"IMAGE_GEN",2,"VIDEO_GEN",3]));
$lazy(proto,"AISubscriptionUpsellMetadata",()=>$M("proto.AISubscriptionUpsellMetadata",[[1,"requestType",15,4,"proto.AISubscriptionRequestType"]],0,0));
$lazy(proto,"AIThreadInfo",()=>$M("proto.AIThreadInfo",[[1,"serverInfo",16,4,"proto.AIThreadInfo.AIThreadServerInfo"],[2,"clientInfo",16,4,"proto.AIThreadInfo.AIThreadClientInfo"]],0,C=>{$lazy(C,"AIThreadClientInfo",()=>$M("proto.AIThreadInfo.AIThreadClientInfo",[[1,"type",15,4,"proto.AIThreadInfo.AIThreadClientInfo.AIThreadType"],[2,"sourceChatJid",13,4]],0,C=>{$lazy(C,"AIThreadType",()=>$E(["UNKNOWN",0,"DEFAULT",1,"INCOGNITO",2,"SIDE_CHAT",3,"PRIVATE_SEARCH_CHAT",4]));}));$lazy(C,"AIThreadServerInfo",()=>$M("proto.AIThreadInfo.AIThreadServerInfo",[[1,"title",13,4]],0,0));}));
$lazy(proto,"Account",()=>$M("proto.Account",[[1,"lid",13,4],[2,"username",13,4],[3,"countryCode",13,4],[4,"isUsernameDeleted",12,4],[6,"pnLearnState",15,4,"proto.Account.PnLearnState"]],0,C=>{$lazy(C,"PnLearnState",()=>$E(["UNSET",0,"SHARED",1,"HIDDEN",2]));}));
$lazy(proto,"ActionLink",()=>$M("proto.ActionLink",[[1,"url",13,4],[2,"buttonTitle",13,4]],0,0));
$lazy(proto,"AutoDownloadSettings",()=>$M("proto.AutoDownloadSettings",[[1,"downloadImages",12,4],[2,"downloadAudio",12,4],[3,"downloadVideo",12,4],[4,"downloadDocuments",12,4]],0,0));
$lazy(proto,"AvatarUserSettings",()=>$M("proto.AvatarUserSettings",[[1,"fbid",13,4],[2,"password",13,4]],0,0));
$lazy(proto,"BizAIMetadataSync",()=>$M("proto.BizAIMetadataSync",[[1,"serverEvent",16,0,"proto.BizAIMetadataSync.ServerEvent"]],["operation",["serverEvent"]],C=>{$lazy(C,"ServerEvent",()=>$M("proto.BizAIMetadataSync.ServerEvent",[[1,"protocolEvent",15,0,"proto.BizAIMetadataSync.ServerEvent.ProtocolEvent"],[2,"agentOnboardingStarted",16,0,"proto.BizAIMetadataSync.ServerEvent.AgentOnboardingStarted"]],["event",["protocolEvent","agentOnboardingStarted"]],C=>{$lazy(C,"AgentOnboardingStarted",()=>$M("proto.BizAIMetadataSync.ServerEvent.AgentOnboardingStarted",[[1,"composerBlockDurationSecs",5,4]],0,0));$lazy(C,"ProtocolEvent",()=>$E(["UNSPECIFIED",0,"AGENT_CHAT_READY",1]));}));}));
$lazy(proto,"BizAccountLinkInfo",()=>$M("proto.BizAccountLinkInfo",[[1,"whatsappBizAcctFbid",6,4],[2,"whatsappAcctNumber",13,4],[3,"issueTime",6,4],[4,"hostStorage",15,4,"proto.BizAccountLinkInfo.HostStorageType"],[5,"accountType",15,4,"proto.BizAccountLinkInfo.AccountType"],[6,"whatsappAcctEmail",13,4]],0,C=>{$lazy(C,"AccountType",()=>$E(["ENTERPRISE",0]));$lazy(C,"HostStorageType",()=>$E(["ON_PREMISE",0,"FACEBOOK",1]));}));
$lazy(proto,"BizAccountPayload",()=>$M("proto.BizAccountPayload",[[1,"vnameCert",16,4,"proto.VerifiedNameCertificate"],[2,"bizAcctLinkInfo",14,4]],0,0));
$lazy(proto,"BizIdentityInfo",()=>$M("proto.BizIdentityInfo",[[1,"vlevel",15,4,"proto.BizIdentityInfo.VerifiedLevelValue"],[2,"vnameCert",16,4,"proto.VerifiedNameCertificate"],[3,"signed",12,4],[4,"revoked",12,4],[5,"hostStorage",15,4,"proto.BizIdentityInfo.HostStorageType"],[6,"actualActors",15,4,"proto.BizIdentityInfo.ActualActorsType"],[7,"privacyModeTs",6,4],[8,"featureControls",6,4]],0,C=>{$lazy(C,"ActualActorsType",()=>$E(["SELF",0,"BSP",1]));$lazy(C,"HostStorageType",()=>$E(["ON_PREMISE",0,"FACEBOOK",1]));$lazy(C,"VerifiedLevelValue",()=>$E(["UNKNOWN",0,"LOW",1,"HIGH",2]));}));
$lazy(proto,"BotAgeCollectionMetadata",()=>$M("proto.BotAgeCollectionMetadata",[[1,"ageCollectionEligible",12,4],[2,"shouldTriggerAgeCollectionOnClient",12,4],[3,"ageCollectionType",15,4,"proto.BotAgeCollectionMetadata.AgeCollectionType"]],0,C=>{$lazy(C,"AgeCollectionType",()=>$E(["O18_BINARY",0,"WAFFLE",1]));}));
$lazy(proto,"BotAgentDeepLinkMetadata",()=>$M("proto.BotAgentDeepLinkMetadata",[[1,"token",13,4],[2,"clientPublicKey",14,4],[5,"pqPairingCiphertext",14,4],[6,"pairingSuite",15,4,"proto.WasaPairingSuite"]],0,0));
$lazy(proto,"BotAgentMetadata",()=>$M("proto.BotAgentMetadata",[[1,"deepLinkMetadata",16,4,"proto.BotAgentDeepLinkMetadata"]],0,0));
$lazy(proto,"BotCapabilityMetadata",()=>$M("proto.BotCapabilityMetadata",[[1,"capabilities",15,3,"proto.BotCapabilityMetadata.BotCapabilityType"]],0,C=>{$lazy(C,"BotCapabilityType",()=>$E(["UNKNOWN",0,"PROGRESS_INDICATOR",1,"RICH_RESPONSE_HEADING",2,"RICH_RESPONSE_NESTED_LIST",3,"AI_MEMORY",4,"RICH_RESPONSE_THREAD_SURFING",5,"RICH_RESPONSE_TABLE",6,"RICH_RESPONSE_CODE",7,"RICH_RESPONSE_STRUCTURED_RESPONSE",8,"RICH_RESPONSE_INLINE_IMAGE",9,"WA_IG_1P_PLUGIN_RANKING_CONTROL",10,"WA_IG_1P_PLUGIN_RANKING_UPDATE_1",11,"WA_IG_1P_PLUGIN_RANKING_UPDATE_2",12,"WA_IG_1P_PLUGIN_RANKING_UPDATE_3",13,"WA_IG_1P_PLUGIN_RANKING_UPDATE_4",14,"WA_IG_1P_PLUGIN_RANKING_UPDATE_5",15,"WA_IG_1P_PLUGIN_RANKING_UPDATE_6",16,"WA_IG_1P_PLUGIN_RANKING_UPDATE_7",17,"WA_IG_1P_PLUGIN_RANKING_UPDATE_8",18,"WA_IG_1P_PLUGIN_RANKING_UPDATE_9",19,"WA_IG_1P_PLUGIN_RANKING_UPDATE_10",20,"RICH_RESPONSE_SUB_HEADING",21,"RICH_RESPONSE_GRID_IMAGE",22,"AI_STUDIO_UGC_MEMORY",23,"RICH_RESPONSE_LATEX",24,"RICH_RESPONSE_MAPS",25,"RICH_RESPONSE_INLINE_REELS",26,"AGENTIC_PLANNING",27,"ACCOUNT_LINKING",28,"STREAMING_DISAGGREGATION",29,"RICH_RESPONSE_GRID_IMAGE_3P",30,"RICH_RESPONSE_LATEX_INLINE",31,"QUERY_PLAN",32,"PROACTIVE_MESSAGE",33,"RICH_RESPONSE_UNIFIED_RESPONSE",34,"PROMOTION_MESSAGE",35,"SIMPLIFIED_PROFILE_PAGE",36,"RICH_RESPONSE_SOURCES_IN_MESSAGE",37,"RICH_RESPONSE_SIDE_BY_SIDE_SURVEY",38,"RICH_RESPONSE_UNIFIED_TEXT_COMPONENT",39,"AI_SHARED_MEMORY",40,"RICH_RESPONSE_UNIFIED_SOURCES",41,"RICH_RESPONSE_UNIFIED_DOMAIN_CITATIONS",42,"RICH_RESPONSE_UR_INLINE_REELS_ENABLED",43,"RICH_RESPONSE_UR_MEDIA_GRID_ENABLED",44,"RICH_RESPONSE_UR_TIMESTAMP_PLACEHOLDER",45,"RICH_RESPONSE_IN_APP_SURVEY",46,"AI_RESPONSE_MODEL_BRANDING",47,"SESSION_TRANSPARENCY_SYSTEM_MESSAGE",48,"RICH_RESPONSE_UR_REASONING",49,"RICH_RESPONSE_UR_ZEITGEIST_CITATIONS",50,"RICH_RESPONSE_UR_ZEITGEIST_CAROUSEL",51,"AI_IMAGINE_LOADING_INDICATOR",52,"RICH_RESPONSE_UR_IMAGINE",53,"AI_IMAGINE_UR_TO_NATIVE_LOADING_INDICATOR",54,"RICH_RESPONSE_UR_BLOKS_ENABLED",55,"RICH_RESPONSE_INLINE_LINKS_ENABLED",56,"RICH_RESPONSE_UR_IMAGINE_VIDEO",57,"JSON_PATCH_STREAMING",58,"AI_TAB_FORCE_CLIPPY",59,"UNIFIED_RESPONSE_EMBEDDED_SCREENS",60,"AI_SUBSCRIPTION_ENABLED",61,"UNIFIED_RESPONSE_AI_CONTENT_SEARCH_ENABLED",62,"UNIFIED_RESPONSE_MARKDOWN_LINKS_ENABLED",63,"AI_RICH_RESPONSE_MAPS_V2_ENABLED",64,"AI_SUBSCRIPTION_METERING_ENABLED",65,"RICH_RESPONSE_SPORTS_WIDGET_ENABLED",66,"AI_RICH_RESPONSE_ARTIFACTS_ENABLED",67,"AI_RICH_RESPONSE_EMAIL_CALENDAR_ENABLED",68,"AI_RICH_RESPONSE_REMINDERS_ENABLED",69,"AI_STOP_GENERATION_ENABLED",70,"AI_RICH_RESPONSE_3P_LINKING_CARD_ENABLED",71,"HATCH_NOTIFICATION_METADATA_EVENT_ENABLED",72,"AI_SUGGESTED_REPLIES_ENABLED",73,"RICH_RESPONSE_IN_APP_SURVEY_BLOKS",74,"RICH_RESPONSE_IMAGE_SOURCE_ATTRIBUTION",75,"HATCH_CONNECTOR_ACTION_CARD_ENABLED",76,"HATCH_SECURE_CREDENTIAL_CARD_ENABLED",77,"HATCH_BROWSER_TASK_CARD_ENABLED",78,"HATCH_ARTIFACT_CARD_ENABLED",79,"AI_STUDY_CENTER_ENABLED",80,"AI_MUSE_JARVIS_SCHEMA_ENABLED",81,"AI_STUDY_QUIZ_ENABLED",82,"HATCH_CVM_ENABLED",83,"RICH_RESPONSE_SOCIAL_ENTITY_PREFETCH_SCHEDULER_ENABLED",84,"AI_MUSE_JARVIS_EXTENDED_CARDS_ENABLED",85,"AI_INTERJECTIONS_ENABLED",86,"AI_RICH_RESPONSE_READ_ALOUD_ENABLED",87,"AI_RICH_RESPONSE_ITEM_LISTS_ENABLED",88,"RICH_RESPONSE_SIDE_BY_SIDE_BUFFER_BOTH",89,"AI_MUSE_JARVIS_ENVELOPE_GZIP_ENABLED",90,"AI_RICH_RESPONSE_INLINE_MEDIA_LIGHTBOX_ENABLED",91,"HATCH_DEVICE_NODE_HOST",92,"AI_MUSE_JARVIS_PAYLOAD_GZIP_ENABLED",93,"AI_RICH_RESPONSE_A2UI_CARDS_ENABLED",94,"AI_RICH_RESPONSE_READ_ALOUD_LENGTH_APPROXIMATION_ENABLED",95,"AI_RICH_RESPONSE_READ_ALOUD_ACTION_TRAY_ENABLED",96,"RICH_RESPONSE_SIDE_BY_SIDE_PARALLEL_STREAMING",97,"AI_MUSE_WALLET_SETUP_UR_ENABLED",98,"AI_MUSE_WALLET_SETUP_ADD_CARD_ENABLED",99,"AI_MUSE_CONNECTOR_RECONNECT_CARD_ENABLED",100,"HATCH_SECURE_CREDENTIAL_PROVIDERS_ENABLED",101,"AI_MUSE_WALLET_CHECKOUT_APPROVAL_ENABLED",102]));}));
$lazy(proto,"BotCommandMetadata",()=>$M("proto.BotCommandMetadata",[[1,"commandName",13,4],[2,"commandDescription",13,4],[3,"commandPrompt",13,4]],0,0));
$lazy(proto,"BotDocumentMessageMetadata",()=>$M("proto.BotDocumentMessageMetadata",[[1,"pluginType",15,4,"proto.BotDocumentMessageMetadata.DocumentPluginType"]],0,C=>{$lazy(C,"DocumentPluginType",()=>$E(["TEXT_EXTRACTION",0,"OCR_AND_IMAGES",1]));}));
$lazy(proto,"BotFeedbackMessage",()=>$M("proto.BotFeedbackMessage",[[1,"messageKey",16,4,"proto.MessageKey"],[2,"kind",15,4,"proto.BotFeedbackMessage.BotFeedbackKind"],[3,"text",13,4],[4,"kindNegative",6,4],[5,"kindPositive",6,4],[6,"kindReport",15,4,"proto.BotFeedbackMessage.ReportKind"],[7,"sideBySideSurveyMetadata",16,4,"proto.BotFeedbackMessage.SideBySideSurveyMetadata"]],0,C=>{$lazy(C,"BotFeedbackKind",()=>$E(["BOT_FEEDBACK_POSITIVE",0,"BOT_FEEDBACK_NEGATIVE_GENERIC",1,"BOT_FEEDBACK_NEGATIVE_HELPFUL",2,"BOT_FEEDBACK_NEGATIVE_INTERESTING",3,"BOT_FEEDBACK_NEGATIVE_ACCURATE",4,"BOT_FEEDBACK_NEGATIVE_SAFE",5,"BOT_FEEDBACK_NEGATIVE_OTHER",6,"BOT_FEEDBACK_NEGATIVE_REFUSED",7,"BOT_FEEDBACK_NEGATIVE_NOT_VISUALLY_APPEALING",8,"BOT_FEEDBACK_NEGATIVE_NOT_RELEVANT_TO_TEXT",9,"BOT_FEEDBACK_NEGATIVE_PERSONALIZED",10,"BOT_FEEDBACK_NEGATIVE_CLARITY",11,"BOT_FEEDBACK_NEGATIVE_DOESNT_LOOK_LIKE_THE_PERSON",12,"BOT_FEEDBACK_NEGATIVE_HALLUCINATION_INTERNAL_ONLY",13,"BOT_FEEDBACK_NEGATIVE",14]));$lazy(C,"BotFeedbackKindMultipleNegative",()=>$E(["BOT_FEEDBACK_MULTIPLE_NEGATIVE_GENERIC",1,"BOT_FEEDBACK_MULTIPLE_NEGATIVE_HELPFUL",2,"BOT_FEEDBACK_MULTIPLE_NEGATIVE_INTERESTING",4,"BOT_FEEDBACK_MULTIPLE_NEGATIVE_ACCURATE",8,"BOT_FEEDBACK_MULTIPLE_NEGATIVE_SAFE",16,"BOT_FEEDBACK_MULTIPLE_NEGATIVE_OTHER",32,"BOT_FEEDBACK_MULTIPLE_NEGATIVE_REFUSED",64,"BOT_FEEDBACK_MULTIPLE_NEGATIVE_NOT_VISUALLY_APPEALING",128,"BOT_FEEDBACK_MULTIPLE_NEGATIVE_NOT_RELEVANT_TO_TEXT",256]));$lazy(C,"BotFeedbackKindMultiplePositive",()=>$E(["BOT_FEEDBACK_MULTIPLE_POSITIVE_GENERIC",1]));$lazy(C,"ReportKind",()=>$E(["NONE",0,"GENERIC",1]));$lazy(C,"SideBySideSurveyMetadata",()=>$M("proto.BotFeedbackMessage.SideBySideSurveyMetadata",[[1,"selectedRequestId",13,4],[2,"surveyId",3,4],[3,"simonSessionFbid",13,4],[4,"responseOtid",13,4],[5,"responseTimestampMsString",13,4],[6,"isSelectedResponsePrimary",12,4],[7,"messageIdToEdit",13,4],[8,"analyticsData",16,4,"proto.BotFeedbackMessage.SideBySideSurveyMetadata.SideBySideSurveyAnalyticsData"],[9,"metaAiAnalyticsData",16,4,"proto.BotFeedbackMessage.SideBySideSurveyMetadata.SidebySideSurveyMetaAiAnalyticsData"]],0,C=>{$lazy(C,"SideBySideSurveyAnalyticsData",()=>$M("proto.BotFeedbackMessage.SideBySideSurveyMetadata.SideBySideSurveyAnalyticsData",[[1,"tessaEvent",13,4],[2,"tessaSessionFbid",13,4],[3,"simonSessionFbid",13,4]],0,0));$lazy(C,"SidebySideSurveyMetaAiAnalyticsData",()=>$M("proto.BotFeedbackMessage.SideBySideSurveyMetadata.SidebySideSurveyMetaAiAnalyticsData",[[1,"surveyId",3,4],[2,"primaryResponseId",13,4],[3,"testArmName",13,4],[4,"timestampMsString",13,4],[5,"ctaImpressionEvent",16,4,"proto.BotFeedbackMessage.SideBySideSurveyMetadata.SidebySideSurveyMetaAiAnalyticsData.SideBySideSurveyCTAImpressionEventData"],[6,"ctaClickEvent",16,4,"proto.BotFeedbackMessage.SideBySideSurveyMetadata.SidebySideSurveyMetaAiAnalyticsData.SideBySideSurveyCTAClickEventData"],[7,"cardImpressionEvent",16,4,"proto.BotFeedbackMessage.SideBySideSurveyMetadata.SidebySideSurveyMetaAiAnalyticsData.SideBySideSurveyCardImpressionEventData"],[8,"responseEvent",16,4,"proto.BotFeedbackMessage.SideBySideSurveyMetadata.SidebySideSurveyMetaAiAnalyticsData.SideBySideSurveyResponseEventData"],[9,"abandonEvent",16,4,"proto.BotFeedbackMessage.SideBySideSurveyMetadata.SidebySideSurveyMetaAiAnalyticsData.SideBySideSurveyAbandonEventData"]],0,C=>{$lazy(C,"SideBySideSurveyAbandonEventData",()=>$M("proto.BotFeedbackMessage.SideBySideSurveyMetadata.SidebySideSurveyMetaAiAnalyticsData.SideBySideSurveyAbandonEventData",[[1,"abandonDwellTimeMsString",13,4]],0,0));$lazy(C,"SideBySideSurveyCTAClickEventData",()=>$M("proto.BotFeedbackMessage.SideBySideSurveyMetadata.SidebySideSurveyMetaAiAnalyticsData.SideBySideSurveyCTAClickEventData",[[1,"isSurveyExpired",12,4],[2,"clickDwellTimeMsString",13,4]],0,0));$lazy(C,"SideBySideSurveyCTAImpressionEventData",()=>$M("proto.BotFeedbackMessage.SideBySideSurveyMetadata.SidebySideSurveyMetaAiAnalyticsData.SideBySideSurveyCTAImpressionEventData",[[1,"isSurveyExpired",12,4]],0,0));$lazy(C,"SideBySideSurveyCardImpressionEventData",()=>$M("proto.BotFeedbackMessage.SideBySideSurveyMetadata.SidebySideSurveyMetaAiAnalyticsData.SideBySideSurveyCardImpressionEventData",[],0,0));$lazy(C,"SideBySideSurveyResponseEventData",()=>$M("proto.BotFeedbackMessage.SideBySideSurveyMetadata.SidebySideSurveyMetaAiAnalyticsData.SideBySideSurveyResponseEventData",[[1,"responseDwellTimeMsString",13,4],[2,"selectedResponseId",13,4]],0,0));}));}));}));
$lazy(proto,"BotGroupMetadata",()=>$M("proto.BotGroupMetadata",[[1,"participantsMetadata",16,1,"proto.BotGroupParticipantMetadata"]],0,0));
$lazy(proto,"BotGroupParticipantMetadata",()=>$M("proto.BotGroupParticipantMetadata",[[1,"botFbid",13,4]],0,0));
$lazy(proto,"BotHistoryShareMetadata",()=>$M("proto.BotHistoryShareMetadata",[[1,"participantsMetadata",16,1,"proto.BotGroupParticipantMetadata"]],0,0));
$lazy(proto,"BotImagineMetadata",()=>$M("proto.BotImagineMetadata",[[1,"imagineType",15,4,"proto.BotImagineMetadata.ImagineType"],[2,"shortPrompt",13,4]],0,C=>{$lazy(C,"ImagineType",()=>$E(["UNKNOWN",0,"IMAGINE",1,"MEMU",2,"FLASH",3,"EDIT",4]));}));
$lazy(proto,"BotInfrastructureDiagnostics",()=>$M("proto.BotInfrastructureDiagnostics",[[1,"botBackend",15,4,"proto.BotInfrastructureDiagnostics.BotBackend"],[2,"toolsUsed",13,1],[3,"isThinking",12,4]],0,C=>{$lazy(C,"BotBackend",()=>$E(["AAPI",0,"CLIPPY",1]));}));
$lazy(proto,"BotInterjectionMetadata",()=>$M("proto.BotInterjectionMetadata",[[1,"targetPromptMessageId",13,4],[2,"foldedPromptMessageIds",13,1]],0,0));
$lazy(proto,"BotLinkedAccount",()=>$M("proto.BotLinkedAccount",[[1,"type",15,4,"proto.BotLinkedAccount.BotLinkedAccountType"]],0,C=>{$lazy(C,"BotLinkedAccountType",()=>$E(["BOT_LINKED_ACCOUNT_TYPE_1P",0]));}));
$lazy(proto,"BotLinkedAccountsMetadata",()=>$M("proto.BotLinkedAccountsMetadata",[[1,"accounts",16,1,"proto.BotLinkedAccount"],[2,"acAuthTokens",14,4],[3,"acErrorCode",2,4]],0,0));
$lazy(proto,"BotMediaMetadata",()=>$M("proto.BotMediaMetadata",[[1,"fileSha256",13,4],[2,"mediaKey",13,4],[3,"fileEncSha256",13,4],[4,"directPath",13,4],[5,"mediaKeyTimestamp",5,4],[6,"mimetype",13,4],[7,"orientationType",15,4,"proto.BotMediaMetadata.OrientationType"]],0,C=>{$lazy(C,"OrientationType",()=>$E(["CENTER",1,"LEFT",2,"RIGHT",3]));}));
$lazy(proto,"BotMemoryFact",()=>$M("proto.BotMemoryFact",[[1,"fact",13,4],[2,"factId",13,4]],0,0));
$lazy(proto,"BotMemoryMetadata",()=>$M("proto.BotMemoryMetadata",[[1,"addedFacts",16,1,"proto.BotMemoryFact"],[2,"removedFacts",16,1,"proto.BotMemoryFact"],[3,"disclaimer",13,4]],0,0));
$lazy(proto,"BotMemuMetadata",()=>$M("proto.BotMemuMetadata",[[1,"faceImages",16,1,"proto.BotMediaMetadata"]],0,0));
$lazy(proto,"BotMessageOrigin",()=>$M("proto.BotMessageOrigin",[[1,"type",15,4,"proto.BotMessageOrigin.BotMessageOriginType"],[2,"proactiveMessageCampaignId",13,4]],0,C=>{$lazy(C,"BotMessageOriginType",()=>$E(["BOT_MESSAGE_ORIGIN_TYPE_AI_INITIATED",0,"BOT_MESSAGE_ORIGIN_TYPE_META_AI_THREAD_WELCOME",1]));}));
$lazy(proto,"BotMessageOriginMetadata",()=>$M("proto.BotMessageOriginMetadata",[[1,"origins",16,1,"proto.BotMessageOrigin"]],0,0));
$lazy(proto,"BotMessageSharingInfo",()=>$M("proto.BotMessageSharingInfo",[[1,"botEntryPointOrigin",15,4,"proto.BotMetricsEntryPoint"],[2,"forwardScore",3,4]],0,0));
$lazy(proto,"BotMetadata",()=>$M("proto.BotMetadata",[[2,"personaId",13,4],[3,"pluginMetadata",16,4,"proto.BotPluginMetadata"],[4,"suggestedPromptMetadata",16,4,"proto.BotSuggestedPromptMetadata"],[5,"invokerJid",13,4],[6,"sessionMetadata",16,4,"proto.BotSessionMetadata"],[7,"memuMetadata",16,4,"proto.BotMemuMetadata"],[8,"timezone",13,4],[9,"reminderMetadata",16,4,"proto.BotReminderMetadata"],[10,"modelMetadata",16,4,"proto.BotModelMetadata"],[11,"messageDisclaimerText",13,4],[12,"progressIndicatorMetadata",16,4,"proto.BotProgressIndicatorMetadata"],[13,"capabilityMetadata",16,4,"proto.BotCapabilityMetadata"],[14,"imagineMetadata",16,4,"proto.BotImagineMetadata"],[15,"memoryMetadata",16,4,"proto.BotMemoryMetadata"],[16,"renderingMetadata",16,4,"proto.BotRenderingMetadata"],[17,"botMetricsMetadata",16,4,"proto.BotMetricsMetadata"],[18,"botLinkedAccountsMetadata",16,4,"proto.BotLinkedAccountsMetadata"],[19,"richResponseSourcesMetadata",16,4,"proto.BotSourcesMetadata"],[20,"aiConversationContext",14,4],[21,"botPromotionMessageMetadata",16,4,"proto.BotPromotionMessageMetadata"],[22,"botModeSelectionMetadata",16,4,"proto.BotModeSelectionMetadata"],[23,"botQuotaMetadata",16,4,"proto.BotQuotaMetadata"],[24,"botAgeCollectionMetadata",16,4,"proto.BotAgeCollectionMetadata"],[25,"conversationStarterPromptId",13,4],[26,"botResponseId",13,4],[27,"verificationMetadata",16,4,"proto.BotSignatureVerificationMetadata"],[28,"unifiedResponseMutation",16,4,"proto.BotUnifiedResponseMutation"],[29,"botMessageOriginMetadata",16,4,"proto.BotMessageOriginMetadata"],[30,"inThreadSurveyMetadata",16,4,"proto.InThreadSurveyMetadata"],[31,"botThreadInfo",16,4,"proto.AIThreadInfo"],[32,"regenerateMetadata",16,4,"proto.AIRegenerateMetadata"],[33,"sessionTransparencyMetadata",16,4,"proto.SessionTransparencyMetadata"],[34,"botDocumentMessageMetadata",16,4,"proto.BotDocumentMessageMetadata"],[35,"botGroupMetadata",16,4,"proto.BotGroupMetadata"],[36,"botRenderingConfigMetadata",16,4,"proto.BotRenderingConfigMetadata"],[37,"botInfrastructureDiagnostics",16,4,"proto.BotInfrastructureDiagnostics"],[38,"aiMediaCollectionMetadata",16,4,"proto.AIMediaCollectionMetadata"],[39,"commandMetadata",16,4,"proto.BotCommandMetadata"],[40,"resolvedToolCallMetadata",16,4,"proto.BotResolvedToolCallMetadata"],[41,"subscriptionUpsellMetadata",16,4,"proto.AISubscriptionUpsellMetadata"],[42,"pttPromptMetadata",16,4,"proto.BotPttPromptMetadata"],[43,"botHistoryShareMetadata",16,4,"proto.BotHistoryShareMetadata"],[44,"responseStoppedByUser",12,4],[45,"interjectionMetadata",16,4,"proto.BotInterjectionMetadata"],[46,"responsePartMetadata",16,4,"proto.BotResponsePartMetadata"],[47,"promptTemplateMetadata",16,4,"proto.BotPromptTemplateMetadata"],[48,"streamPhase",15,4,"proto.BotMetadata.StreamPhase"],[999,"internalMetadata",14,4]],0,C=>{$lazy(C,"StreamPhase",()=>$E(["UNSPECIFIED",0,"FIRST",1,"INNER",2,"LAST",3]));}));
$lazy(proto,"BotMetricsEntryPoint",()=>$E(["UNDEFINED_ENTRY_POINT",0,"FAVICON",1,"CHATLIST",2,"AISEARCH_NULL_STATE_PAPER_PLANE",3,"AISEARCH_NULL_STATE_SUGGESTION",4,"AISEARCH_TYPE_AHEAD_SUGGESTION",5,"AISEARCH_TYPE_AHEAD_PAPER_PLANE",6,"AISEARCH_TYPE_AHEAD_RESULT_CHATLIST",7,"AISEARCH_TYPE_AHEAD_RESULT_MESSAGES",8,"AIVOICE_SEARCH_BAR",9,"AIVOICE_FAVICON",10,"AISTUDIO",11,"DEEPLINK",12,"NOTIFICATION",13,"PROFILE_MESSAGE_BUTTON",14,"FORWARD",15,"APP_SHORTCUT",16,"FF_FAMILY",17,"AI_TAB",18,"AI_HOME",19,"AI_DEEPLINK_IMMERSIVE",20,"AI_DEEPLINK",21,"META_AI_CHAT_SHORTCUT_AI_STUDIO",22,"UGC_CHAT_SHORTCUT_AI_STUDIO",23,"NEW_CHAT_AI_STUDIO",24,"AIVOICE_FAVICON_CALL_HISTORY",25,"ASK_META_AI_CONTEXT_MENU",26,"ASK_META_AI_CONTEXT_MENU_1ON1",27,"ASK_META_AI_CONTEXT_MENU_GROUP",28,"INVOKE_META_AI_1ON1",29,"INVOKE_META_AI_GROUP",30,"META_AI_FORWARD",31,"NEW_CHAT_AI_CONTACT",32,"MESSAGE_QUICK_ACTION_1_ON_1_CHAT",33,"MESSAGE_QUICK_ACTION_GROUP_CHAT",34,"ATTACHMENT_TRAY_1_ON_1_CHAT",35,"ATTACHMENT_TRAY_GROUP_CHAT",36,"ASK_META_AI_MEDIA_VIEWER_1ON1",37,"ASK_META_AI_MEDIA_VIEWER_GROUP",38,"MEDIA_PICKER_1_ON_1_CHAT",39,"MEDIA_PICKER_GROUP_CHAT",40,"ASK_META_AI_NO_SEARCH_RESULTS",41,"META_AI_SETTINGS",45,"WEB_INTRO_PANEL",46,"WEB_NAVIGATION_BAR",47,"GROUP_MEMBER",54,"CHATLIST_SEARCH",55,"NEW_CHAT_LIST",56,"CONTACTS_TAB",57,"NEW_3P_AGENT_CREATION",58,"SHARE",59,"BIRTHDAY_BANNER",60]));
$lazy(proto,"BotMetricsMetadata",()=>$M("proto.BotMetricsMetadata",[[1,"destinationId",13,4],[2,"destinationEntryPoint",15,4,"proto.BotMetricsEntryPoint"],[3,"threadOrigin",15,4,"proto.BotMetricsThreadEntryPoint"]],0,0));
$lazy(proto,"BotMetricsThreadEntryPoint",()=>$E(["AI_TAB_THREAD",1,"AI_HOME_THREAD",2,"AI_DEEPLINK_IMMERSIVE_THREAD",3,"AI_DEEPLINK_THREAD",4,"ASK_META_AI_CONTEXT_MENU_THREAD",5]));
$lazy(proto,"BotModeSelectionMetadata",()=>$M("proto.BotModeSelectionMetadata",[[1,"mode",15,3,"proto.BotModeSelectionMetadata.BotUserSelectionMode"],[2,"overrideMode",3,3]],0,C=>{$lazy(C,"BotUserSelectionMode",()=>$E(["DEFAULT_MODE",0,"THINK_HARD_MODE",1]));}));
$lazy(proto,"BotModelMetadata",()=>$M("proto.BotModelMetadata",[[1,"modelType",15,4,"proto.BotModelMetadata.ModelType"],[2,"premiumModelStatus",15,4,"proto.BotModelMetadata.PremiumModelStatus"],[3,"modelNameOverride",13,4]],0,C=>{$lazy(C,"ModelType",()=>$E(["UNKNOWN_TYPE",0,"LLAMA_PROD",1,"LLAMA_PROD_PREMIUM",2]));$lazy(C,"PremiumModelStatus",()=>$E(["UNKNOWN_STATUS",0,"AVAILABLE",1,"QUOTA_EXCEED_LIMIT",2]));}));
$lazy(proto,"BotPluginMetadata",()=>$M("proto.BotPluginMetadata",[[1,"provider",15,4,"proto.BotPluginMetadata.SearchProvider"],[2,"pluginType",15,4,"proto.BotPluginMetadata.PluginType"],[3,"thumbnailCdnUrl",13,4],[4,"profilePhotoCdnUrl",13,4],[5,"searchProviderUrl",13,4],[6,"referenceIndex",3,4],[7,"expectedLinksCount",3,4],[9,"searchQuery",13,4],[10,"parentPluginMessageKey",16,4,"proto.MessageKey"],[11,"deprecatedField",15,4,"proto.BotPluginMetadata.PluginType"],[12,"parentPluginType",15,4,"proto.BotPluginMetadata.PluginType"],[13,"faviconCdnUrl",13,4]],0,C=>{$lazy(C,"PluginType",()=>$E(["UNKNOWN_PLUGIN",0,"REELS",1,"SEARCH",2]));$lazy(C,"SearchProvider",()=>$E(["UNKNOWN",0,"BING",1,"GOOGLE",2,"SUPPORT",3]));}));
$lazy(proto,"BotProgressIndicatorMetadata",()=>$M("proto.BotProgressIndicatorMetadata",[[1,"progressDescription",13,4],[2,"stepsMetadata",16,1,"proto.BotProgressIndicatorMetadata.BotPlanningStepMetadata"],[3,"estimatedCompletionTime",5,4]],0,C=>{$lazy(C,"BotPlanningStepMetadata",()=>$M("proto.BotProgressIndicatorMetadata.BotPlanningStepMetadata",[[1,"statusTitle",13,4],[2,"statusBody",13,4],[3,"sourcesMetadata",16,1,"proto.BotProgressIndicatorMetadata.BotPlanningStepMetadata.BotPlanningSearchSourcesMetadata"],[4,"status",15,4,"proto.BotProgressIndicatorMetadata.BotPlanningStepMetadata.PlanningStepStatus"],[5,"isReasoning",12,4],[6,"isEnhancedSearch",12,4],[7,"sections",16,1,"proto.BotProgressIndicatorMetadata.BotPlanningStepMetadata.BotPlanningStepSectionMetadata"]],0,C=>{$lazy(C,"BotPlanningSearchSourceMetadata",()=>$M("proto.BotProgressIndicatorMetadata.BotPlanningStepMetadata.BotPlanningSearchSourceMetadata",[[1,"title",13,4],[2,"provider",15,4,"proto.BotProgressIndicatorMetadata.BotPlanningStepMetadata.BotSearchSourceProvider"],[3,"sourceUrl",13,4],[4,"favIconUrl",13,4]],0,0));$lazy(C,"BotPlanningSearchSourcesMetadata",()=>$M("proto.BotProgressIndicatorMetadata.BotPlanningStepMetadata.BotPlanningSearchSourcesMetadata",[[1,"sourceTitle",13,4],[2,"provider",15,4,"proto.BotProgressIndicatorMetadata.BotPlanningStepMetadata.BotPlanningSearchSourcesMetadata.BotPlanningSearchSourceProvider"],[3,"sourceUrl",13,4]],0,C=>{$lazy(C,"BotPlanningSearchSourceProvider",()=>$E(["UNKNOWN",0,"OTHER",1,"GOOGLE",2,"BING",3]));}));$lazy(C,"BotPlanningStepSectionMetadata",()=>$M("proto.BotProgressIndicatorMetadata.BotPlanningStepMetadata.BotPlanningStepSectionMetadata",[[1,"sectionTitle",13,4],[2,"sectionBody",13,4],[3,"sourcesMetadata",16,1,"proto.BotProgressIndicatorMetadata.BotPlanningStepMetadata.BotPlanningSearchSourceMetadata"]],0,0));$lazy(C,"BotSearchSourceProvider",()=>$E(["UNKNOWN_PROVIDER",0,"OTHER",1,"GOOGLE",2,"BING",3]));$lazy(C,"PlanningStepStatus",()=>$E(["UNKNOWN",0,"PLANNED",1,"EXECUTING",2,"FINISHED",3]));}));}));
$lazy(proto,"BotPromotionMessageMetadata",()=>$M("proto.BotPromotionMessageMetadata",[[1,"promotionType",15,4,"proto.BotPromotionMessageMetadata.BotPromotionType"],[2,"buttonTitle",13,4]],0,C=>{$lazy(C,"BotPromotionType",()=>$E(["UNKNOWN_TYPE",0,"C50",1,"SURVEY_PLATFORM",2]));}));
$lazy(proto,"BotPromptSuggestion",()=>$M("proto.BotPromptSuggestion",[[1,"prompt",13,4],[2,"promptId",13,4]],0,0));
$lazy(proto,"BotPromptSuggestions",()=>$M("proto.BotPromptSuggestions",[[1,"suggestions",16,1,"proto.BotPromptSuggestion"]],0,0));
$lazy(proto,"BotPromptTemplateMetadata",()=>$M("proto.BotPromptTemplateMetadata",[[1,"promptKey",13,4]],0,0));
$lazy(proto,"BotPttPromptMetadata",()=>$M("proto.BotPttPromptMetadata",[[1,"transcript",13,4]],0,0));
$lazy(proto,"BotQuotaMetadata",()=>$M("proto.BotQuotaMetadata",[[1,"botFeatureQuotaMetadata",16,1,"proto.BotQuotaMetadata.BotFeatureQuotaMetadata"]],0,C=>{$lazy(C,"BotFeatureQuotaMetadata",()=>$M("proto.BotQuotaMetadata.BotFeatureQuotaMetadata",[[1,"featureType",15,4,"proto.BotQuotaMetadata.BotFeatureQuotaMetadata.BotFeatureType"],[2,"remainingQuota",3,4],[3,"expirationTimestamp",6,4]],0,C=>{$lazy(C,"BotFeatureType",()=>$E(["UNKNOWN_FEATURE",0,"REASONING_FEATURE",1]));}));}));
$lazy(proto,"BotReminderMetadata",()=>$M("proto.BotReminderMetadata",[[1,"requestMessageKey",16,4,"proto.MessageKey"],[2,"action",15,4,"proto.BotReminderMetadata.ReminderAction"],[3,"name",13,4],[4,"nextTriggerTimestamp",6,4],[5,"frequency",15,4,"proto.BotReminderMetadata.ReminderFrequency"]],0,C=>{$lazy(C,"ReminderAction",()=>$E(["NOTIFY",1,"CREATE",2,"DELETE",3,"UPDATE",4]));$lazy(C,"ReminderFrequency",()=>$E(["ONCE",1,"DAILY",2,"WEEKLY",3,"BIWEEKLY",4,"MONTHLY",5]));}));
$lazy(proto,"BotRenderingConfigMetadata",()=>$M("proto.BotRenderingConfigMetadata",[[1,"bloksVersioningId",13,4],[2,"pixelDensity",0,4]],0,0));
$lazy(proto,"BotRenderingMetadata",()=>$M("proto.BotRenderingMetadata",[[1,"keywords",16,1,"proto.BotRenderingMetadata.Keyword"]],0,C=>{$lazy(C,"Keyword",()=>$M("proto.BotRenderingMetadata.Keyword",[[1,"value",13,4],[2,"associatedPrompts",13,1]],0,0));}));
$lazy(proto,"BotResolvedToolCallMetadata",()=>$M("proto.BotResolvedToolCallMetadata",[[1,"toolCallId",13,4],[2,"resolutionDataSerialized",13,4]],0,0));
$lazy(proto,"BotResponsePartMetadata",()=>$M("proto.BotResponsePartMetadata",[[1,"morePartsExpected",12,4]],0,0));
$lazy(proto,"BotSessionMetadata",()=>$M("proto.BotSessionMetadata",[[1,"sessionId",13,4],[2,"sessionSource",15,4,"proto.BotSessionSource"]],0,0));
$lazy(proto,"BotSessionSource",()=>$E(["NONE",0,"NULL_STATE",1,"TYPEAHEAD",2,"USER_INPUT",3,"EMU_FLASH",4,"EMU_FLASH_FOLLOWUP",5,"VOICE",6,"AI_HOME_SESSION",7]));
$lazy(proto,"BotSignatureVerificationMetadata",()=>$M("proto.BotSignatureVerificationMetadata",[[1,"proofs",16,1,"proto.BotSignatureVerificationUseCaseProof"]],0,0));
$lazy(proto,"BotSignatureVerificationUseCaseProof",()=>$M("proto.BotSignatureVerificationUseCaseProof",[[1,"version",2,4],[2,"useCase",15,4,"proto.BotSignatureVerificationUseCaseProof.BotSignatureUseCase"],[3,"signature",14,4],[4,"certificateChain",14,1],[5,"certificateChainSki",16,1,"proto.BotSignatureVerificationUseCaseProof.CertificateSKI"]],0,C=>{$lazy(C,"BotSignatureUseCase",()=>$E(["UNSPECIFIED",0,"WA_BOT_MSG",1,"WA_TEE_BOT_MSG",2,"P2P_PILLS",3,"WA_WAFFLE",4,"WA_FEATURE_PKI",5,"WA_CAPI_CARD",6]));$lazy(C,"CertificateSKI",()=>$M("proto.BotSignatureVerificationUseCaseProof.CertificateSKI",[[1,"useCase",15,4,"proto.BotSignatureVerificationUseCaseProof.BotSignatureUseCase"],[2,"ski",14,4]],0,0));}));
$lazy(proto,"BotSourcesMetadata",()=>$M("proto.BotSourcesMetadata",[[1,"sources",16,1,"proto.BotSourcesMetadata.BotSourceItem"]],0,C=>{$lazy(C,"BotSourceItem",()=>$M("proto.BotSourcesMetadata.BotSourceItem",[[1,"provider",15,4,"proto.BotSourcesMetadata.BotSourceItem.SourceProvider"],[2,"thumbnailCdnUrl",13,4],[3,"sourceProviderUrl",13,4],[4,"sourceQuery",13,4],[5,"faviconCdnUrl",13,4],[6,"citationNumber",3,4],[7,"sourceTitle",13,4]],0,C=>{$lazy(C,"SourceProvider",()=>$E(["UNKNOWN",0,"BING",1,"GOOGLE",2,"SUPPORT",3,"OTHER",4]));}));}));
$lazy(proto,"BotSuggestedPromptMetadata",()=>$M("proto.BotSuggestedPromptMetadata",[[1,"suggestedPrompts",13,1],[2,"selectedPromptIndex",3,4],[3,"promptSuggestions",16,4,"proto.BotPromptSuggestions"],[4,"selectedPromptId",13,4]],0,0));
$lazy(proto,"BotUnifiedResponseMutation",()=>$M("proto.BotUnifiedResponseMutation",[[1,"sbsMetadata",16,4,"proto.BotUnifiedResponseMutation.SideBySideMetadata"],[2,"mediaDetailsMetadataList",16,1,"proto.BotUnifiedResponseMutation.MediaDetailsMetadata"]],0,C=>{$lazy(C,"MediaDetailsMetadata",()=>$M("proto.BotUnifiedResponseMutation.MediaDetailsMetadata",[[1,"id",13,4],[2,"highResMedia",16,4,"proto.BotMediaMetadata"],[3,"previewMedia",16,4,"proto.BotMediaMetadata"]],0,0));$lazy(C,"SideBySideMetadata",()=>$M("proto.BotUnifiedResponseMutation.SideBySideMetadata",[[1,"primaryResponseId",13,4],[2,"surveyCtaHasRendered",12,4]],0,0));}));
$lazy(proto,"CallLogRecord",()=>$M("proto.CallLogRecord",[[1,"callResult",15,4,"proto.CallLogRecord.CallResult"],[2,"isDndMode",12,4],[3,"silenceReason",15,4,"proto.CallLogRecord.SilenceReason"],[4,"duration",5,4],[5,"startTime",5,4],[6,"isIncoming",12,4],[7,"isVideo",12,4],[8,"isCallLink",12,4],[9,"callLinkToken",13,4],[10,"scheduledCallId",13,4],[11,"callId",13,4],[12,"callCreatorJid",13,4],[13,"groupJid",13,4],[14,"participants",16,1,"proto.CallLogRecord.ParticipantInfo"],[15,"callType",15,4,"proto.CallLogRecord.CallType"]],0,C=>{$lazy(C,"CallResult",()=>$E(["CONNECTED",0,"REJECTED",1,"CANCELLED",2,"ACCEPTEDELSEWHERE",3,"MISSED",4,"INVALID",5,"UNAVAILABLE",6,"UPCOMING",7,"FAILED",8,"ABANDONED",9,"ONGOING",10]));$lazy(C,"CallType",()=>$E(["REGULAR",0,"SCHEDULED_CALL",1,"VOICE_CHAT",2]));$lazy(C,"GuestInfo",()=>$M("proto.CallLogRecord.GuestInfo",[[1,"pushName",13,4]],0,0));$lazy(C,"ParticipantInfo",()=>$M("proto.CallLogRecord.ParticipantInfo",[[1,"userJid",13,4],[2,"callResult",15,4,"proto.CallLogRecord.CallResult"],[3,"guestInfo",16,4,"proto.CallLogRecord.GuestInfo"]],0,0));$lazy(C,"SilenceReason",()=>$E(["NONE",0,"SCHEDULED",1,"PRIVACY",2,"LIGHTWEIGHT",3]));}));
$lazy(proto,"CertChain",()=>$M("proto.CertChain",[[1,"leaf",16,4,"proto.CertChain.NoiseCertificate"],[2,"intermediate",16,4,"proto.CertChain.NoiseCertificate"]],0,C=>{$lazy(C,"NoiseCertificate",()=>$M("proto.CertChain.NoiseCertificate",[[1,"details",14,4],[2,"signature",14,4],[3,"altSignature",14,4]],0,C=>{$lazy(C,"Details",()=>$M("proto.CertChain.NoiseCertificate.Details",[[1,"serial",3,4],[2,"issuerSerial",3,4],[3,"key",14,4],[4,"notBefore",6,4],[5,"notAfter",6,4],[6,"altKey",14,4],[8,"certificateProfile",15,4,"proto.CertChain.NoiseCertificate.Details.CertificateProfile"]],0,C=>{$lazy(C,"CertificateProfile",()=>$E(["CERTIFICATE_PROFILE_UNSPECIFIED",0,"XED25519_X25519",1,"P_384_X25519_ML_KEM_512",2,"RSA_3072_X25519_ML_KEM_512",3,"XED25519_ML_DSA_44_X25519_ML_KEM_512",4,"XED25519_ML_DSA_65_X25519_ML_KEM_512",5,"XED25519_X25519_ML_KEM_512",6]));}));}));}));
$lazy(proto,"ChatLockSettings",()=>$M("proto.ChatLockSettings",[[1,"hideLockedChats",12,4],[2,"secretCode",16,4,"proto.UserPassword"]],0,0));
$lazy(proto,"ChatModeFutureProofRecord",()=>$M("proto.ChatModeFutureProofRecord",[[1,"fpVersion",3,4],[2,"fpType",3,4],[3,"fpBlob",14,4]],0,0));
$lazy(proto,"ChatModeFutureProofState",()=>$M("proto.ChatModeFutureProofState",[[1,"chatId",13,4],[2,"records",16,1,"proto.ChatModeFutureProofRecord"]],0,0));
$lazy(proto,"ChatRowOpaqueData",()=>$M("proto.ChatRowOpaqueData",[[1,"draftMessage",16,4,"proto.ChatRowOpaqueData.DraftMessage"]],0,C=>{$lazy(C,"DraftMessage",()=>$M("proto.ChatRowOpaqueData.DraftMessage",[[1,"text",13,4],[2,"omittedUrl",13,4],[3,"ctwaContextLinkData",16,4,"proto.ChatRowOpaqueData.DraftMessage.CtwaContextLinkData"],[4,"ctwaContext",16,4,"proto.ChatRowOpaqueData.DraftMessage.CtwaContextData"],[5,"timestamp",5,4]],0,C=>{$lazy(C,"CtwaContextData",()=>$M("proto.ChatRowOpaqueData.DraftMessage.CtwaContextData",[[1,"conversionSource",13,4],[2,"conversionData",14,4],[3,"sourceUrl",13,4],[4,"sourceId",13,4],[5,"sourceType",13,4],[6,"title",13,4],[7,"description",13,4],[8,"thumbnail",13,4],[9,"thumbnailUrl",13,4],[10,"mediaType",15,4,"proto.ChatRowOpaqueData.DraftMessage.CtwaContextData.ContextInfoExternalAdReplyInfoMediaType"],[11,"mediaUrl",13,4],[12,"isSuspiciousLink",12,4]],0,C=>{$lazy(C,"ContextInfoExternalAdReplyInfoMediaType",()=>$E(["NONE",0,"IMAGE",1,"VIDEO",2]));}));$lazy(C,"CtwaContextLinkData",()=>$M("proto.ChatRowOpaqueData.DraftMessage.CtwaContextLinkData",[[1,"context",13,4],[2,"sourceUrl",13,4],[3,"icebreaker",13,4],[4,"phone",13,4]],0,0));}));}));
$lazy(proto,"Citation",()=>$M("proto.Citation",[[1,"title",13,0],[2,"subtitle",13,0],[3,"cmsId",13,0],[4,"imageUrl",13,0]],0,0));
$lazy(proto,"ClientPairingProps",()=>$M("proto.ClientPairingProps",[[1,"isChatDbLidMigrated",12,4],[2,"isSyncdPureLidSession",12,4],[3,"isSyncdSnapshotRecoveryEnabled",12,4],[4,"isHsThumbnailSyncEnabled",12,4],[5,"subscriptionSyncPayload",14,4],[6,"isBotJidDbMigrated",12,4],[7,"companionAddPeerPayload",14,4],[8,"isCompanionRegistrationFgsEnabled",12,4],[10,"isCompanionPairingProgressUiEnabled",12,4]],0,0));
$lazy(proto,"ClientPayload",()=>$M("proto.ClientPayload",[[1,"username",6,4],[3,"passive",12,4],[5,"userAgent",16,4,"proto.ClientPayload.UserAgent"],[6,"webInfo",16,4,"proto.ClientPayload.WebInfo"],[7,"pushName",13,4],[9,"sessionId",9,4],[10,"shortConnect",12,4],[12,"connectType",15,4,"proto.ClientPayload.ConnectType"],[13,"connectReason",15,4,"proto.ClientPayload.ConnectReason"],[14,"shards",2,3],[15,"dnsSource",16,4,"proto.ClientPayload.DNSSource"],[16,"connectAttemptCount",3,4],[18,"device",3,4],[19,"devicePairingData",16,4,"proto.ClientPayload.DevicePairingRegistrationData"],[20,"product",15,4,"proto.ClientPayload.Product"],[21,"fbCat",14,4],[22,"fbUserAgent",14,4],[23,"oc",12,4],[24,"lc",2,4],[30,"iosAppExtension",15,4,"proto.ClientPayload.IOSAppExtension"],[31,"fbAppId",6,4],[32,"fbDeviceId",14,4],[33,"pull",12,4],[34,"paddingBytes",14,4],[36,"yearClass",2,4],[37,"memClass",2,4],[38,"interopData",16,4,"proto.ClientPayload.InteropData"],[40,"trafficAnonymization",15,4,"proto.ClientPayload.TrafficAnonymization"],[41,"lidDbMigrated",12,4],[42,"accountType",15,4,"proto.ClientPayload.AccountType"],[43,"connectionSequenceInfo",9,4],[44,"paaLink",12,4],[45,"preacksCount",2,4],[46,"processingQueueSize",2,4],[47,"pairedPeripherals",13,1],[48,"testIsolationId",14,4],[49,"messageSts",5,4],[50,"integrationAttestation",16,4,"proto.ClientPayload.IntegrationAttestation"]],0,C=>{$lazy(C,"AccountType",()=>$E(["DEFAULT",0,"GUEST",1]));$lazy(C,"ConnectReason",()=>$E(["PUSH",0,"USER_ACTIVATED",1,"SCHEDULED",2,"ERROR_RECONNECT",3,"NETWORK_SWITCH",4,"PING_RECONNECT",5,"UNKNOWN",6]));$lazy(C,"ConnectType",()=>$E(["CELLULAR_UNKNOWN",0,"WIFI_UNKNOWN",1,"CELLULAR_EDGE",100,"CELLULAR_IDEN",101,"CELLULAR_UMTS",102,"CELLULAR_EVDO",103,"CELLULAR_GPRS",104,"CELLULAR_HSDPA",105,"CELLULAR_HSUPA",106,"CELLULAR_HSPA",107,"CELLULAR_CDMA",108,"CELLULAR_1XRTT",109,"CELLULAR_EHRPD",110,"CELLULAR_LTE",111,"CELLULAR_HSPAP",112]));$lazy(C,"DNSSource",()=>$M("proto.ClientPayload.DNSSource",[[15,"dnsMethod",15,4,"proto.ClientPayload.DNSSource.DNSResolutionMethod"],[16,"appCached",12,4]],0,C=>{$lazy(C,"DNSResolutionMethod",()=>$E(["SYSTEM",0,"GOOGLE",1,"HARDCODED",2,"OVERRIDE",3,"FALLBACK",4,"MNS",5,"MNS_SECONDARY",6,"SOCKS_PROXY",7]));}));$lazy(C,"DevicePairingRegistrationData",()=>$M("proto.ClientPayload.DevicePairingRegistrationData",[[1,"eRegid",14,4],[2,"eKeytype",14,4],[3,"eIdent",14,4],[4,"eSkeyId",14,4],[5,"eSkeyVal",14,4],[6,"eSkeySig",14,4],[7,"buildHash",14,4],[8,"deviceProps",14,4]],0,0));$lazy(C,"IOSAppExtension",()=>$E(["SHARE_EXTENSION",0,"SERVICE_EXTENSION",1,"INTENTS_EXTENSION",2]));$lazy(C,"IntegrationAttestation",()=>$M("proto.ClientPayload.IntegrationAttestation",[[1,"staticUnbound",13,4],[3,"onlineSigned",13,4]],0,0));$lazy(C,"InteropData",()=>$M("proto.ClientPayload.InteropData",[[1,"accountId",6,4],[2,"token",14,4],[3,"enableReadReceipts",12,4]],0,0));$lazy(C,"Product",()=>$E(["WHATSAPP",0,"MESSENGER",1,"INTEROP",2,"INTEROP_MSGR",3,"WHATSAPP_LID",4]));$lazy(C,"TrafficAnonymization",()=>$E(["OFF",0,"STANDARD",1]));$lazy(C,"UserAgent",()=>$M("proto.ClientPayload.UserAgent",[[1,"platform",15,4,"proto.ClientPayload.UserAgent.Platform"],[2,"appVersion",16,4,"proto.ClientPayload.UserAgent.AppVersion"],[3,"mcc",13,4],[4,"mnc",13,4],[5,"osVersion",13,4],[6,"manufacturer",13,4],[7,"device",13,4],[8,"osBuildNumber",13,4],[9,"phoneId",13,4],[10,"releaseChannel",15,4,"proto.ClientPayload.UserAgent.ReleaseChannel"],[11,"localeLanguageIso6391",13,4],[12,"localeCountryIso31661Alpha2",13,4],[13,"deviceBoard",13,4],[14,"deviceExpId",13,4],[15,"deviceType",15,4,"proto.ClientPayload.UserAgent.DeviceType"],[16,"deviceModelType",13,4],[17,"distributionChannel",15,4,"proto.ClientPayload.UserAgent.DistributionChannel"]],0,C=>{$lazy(C,"AppVersion",()=>$M("proto.ClientPayload.UserAgent.AppVersion",[[1,"primary",3,4],[2,"secondary",3,4],[3,"tertiary",3,4],[4,"quaternary",3,4],[5,"quinary",3,4]],0,0));$lazy(C,"DeviceType",()=>$E(["PHONE",0,"TABLET",1,"DESKTOP",2,"WEARABLE",3,"VR",4,"SMART_DISPLAY",5,"SMART_SPEAKER",6,"AGENT",7]));$lazy(C,"DistributionChannel",()=>$E(["APPSTORE",0,"WEBSITE",1,"TESTFLIGHT",2,"INTERNAL",3]));$lazy(C,"Platform",()=>$E(["ANDROID",0,"IOS",1,"WINDOWS_PHONE",2,"BLACKBERRY",3,"BLACKBERRYX",4,"S40",5,"S60",6,"PYTHON_CLIENT",7,"TIZEN",8,"ENTERPRISE",9,"SMB_ANDROID",10,"KAIOS",11,"SMB_IOS",12,"WINDOWS",13,"WEB",14,"PORTAL",15,"GREEN_ANDROID",16,"GREEN_IPHONE",17,"BLUE_ANDROID",18,"BLUE_IPHONE",19,"FBLITE_ANDROID",20,"MLITE_ANDROID",21,"IGLITE_ANDROID",22,"PAGE",23,"MACOS",24,"OCULUS_MSG",25,"OCULUS_CALL",26,"MILAN",27,"CAPI",28,"WEAROS",29,"ARDEVICE",30,"VRDEVICE",31,"BLUE_WEB",32,"IPAD",33,"TEST",34,"SMART_GLASSES",35,"BLUE_VR",36,"AR_WRIST",37,"WAIL",38,"WORK_ANDROID",39,"WORK_IOS",40,"AUTOMOTIVE",41,"WAIL_ALEXA",42,"WAIL_WAI",43,"WAIL_WINDOWS",44]));$lazy(C,"ReleaseChannel",()=>$E(["RELEASE",0,"BETA",1,"ALPHA",2,"DEBUG",3]));}));$lazy(C,"WebInfo",()=>$M("proto.ClientPayload.WebInfo",[[1,"refToken",13,4],[2,"version",13,4],[3,"webdPayload",16,4,"proto.ClientPayload.WebInfo.WebdPayload"],[4,"webSubPlatform",15,4,"proto.ClientPayload.WebInfo.WebSubPlatform"],[5,"browser",13,4],[6,"browserVersion",13,4]],0,C=>{$lazy(C,"WebSubPlatform",()=>$E(["WEB_BROWSER",0,"APP_STORE",1,"WIN_STORE",2,"DARWIN",3,"WIN32",4,"WIN_HYBRID",5]));$lazy(C,"WebdPayload",()=>$M("proto.ClientPayload.WebInfo.WebdPayload",[[1,"usesParticipantInKey",12,4],[2,"supportsStarredMessages",12,4],[3,"supportsDocumentMessages",12,4],[4,"supportsUrlMessages",12,4],[5,"supportsMediaRetry",12,4],[6,"supportsE2EImage",12,4],[7,"supportsE2EVideo",12,4],[8,"supportsE2EAudio",12,4],[9,"supportsE2EDocument",12,4],[10,"documentTypes",13,4],[11,"features",14,4]],0,0));}));}));
$lazy(proto,"CoexStateSync",()=>$M("proto.CoexStateSync",[[1,"collectionMutations",16,1,"proto.CoexStateSync.CollectionMutations"]],0,C=>{$lazy(C,"CollectionMutations",()=>$M("proto.CoexStateSync.CollectionMutations",[[1,"collection",13,4],[2,"mutations",16,1,"proto.CoexStateSync.Mutation"]],0,0));$lazy(C,"Mutation",()=>$M("proto.CoexStateSync.Mutation",[[1,"index",16,4,"proto.SyncdIndex"],[2,"value",16,4,"proto.SyncdValue"],[3,"dirtyVersion",6,4],[4,"operation",15,4,"proto.SyncdMutation.SyncdOperation"]],0,0));}));
$lazy(proto,"CollectionName",()=>$E(["COLLECTION_NAME_UNKNOWN",0,"REGULAR",1,"REGULAR_LOW",2,"REGULAR_HIGH",3,"CRITICAL_BLOCK",4,"CRITICAL_UNBLOCK_LOW",5]));
$lazy(proto,"CommentMetadata",()=>$M("proto.CommentMetadata",[[1,"commentParentKey",16,4,"proto.MessageKey"],[2,"replyCount",3,4]],0,0));
$lazy(proto,"CompanionCommitment",()=>$M("proto.CompanionCommitment",[[1,"hash",14,4]],0,0));
$lazy(proto,"CompanionEphemeralIdentity",()=>$M("proto.CompanionEphemeralIdentity",[[1,"publicKey",14,4],[2,"deviceType",15,4,"proto.DeviceProps.PlatformType"],[3,"ref",13,4],[4,"offeredSuite",15,4,"proto.ShortcakeSuite"]],0,0));
$lazy(proto,"CompanionRecoverySession",()=>$M("proto.CompanionRecoverySession",[[1,"recoverySessionPubKey",14,4],[2,"timestamp",5,4],[3,"primaryRecoveryPubKey",14,4],[4,"primaryIdentityPubKey",14,4],[5,"originalCompanionIdentityPubKey",14,4]],0,0));
$lazy(proto,"CompanionRecoverySessionSigned",()=>$M("proto.CompanionRecoverySessionSigned",[[1,"companionRecoverySession",14,4],[2,"sessionSignature",14,4],[3,"delegationSignature",14,4],[4,"companionRecoveryPubKey",14,4],[5,"companionRecoveryTimestamp",5,4],[6,"companionRecoveryKeyOriginalSig",14,4],[7,"companionRecoveryKeyNewSig",14,4],[8,"companionIdentityPubKey",14,4],[9,"companionKemCiphertext",14,4]],0,0));
$lazy(proto,"Config",()=>$M("proto.Config",[[1,"field",17,0,"proto.Field",4099]],0,0));
$lazy(proto,"ContextInfo",()=>$M("proto.ContextInfo",[[1,"stanzaId",13,4],[2,"participant",13,4],[3,"quotedMessage",16,4,"proto.Message"],[4,"remoteJid",13,4],[15,"mentionedJid",13,1],[18,"conversionSource",13,4],[19,"conversionData",14,4],[20,"conversionDelaySeconds",3,4],[21,"forwardingScore",3,4],[22,"isForwarded",12,4],[23,"quotedAd",16,4,"proto.ContextInfo.AdReplyInfo"],[24,"placeholderKey",16,4,"proto.MessageKey"],[25,"expiration",3,4],[26,"ephemeralSettingTimestamp",5,4],[27,"ephemeralSharedSecret",14,4],[28,"externalAdReply",16,4,"proto.ContextInfo.ExternalAdReplyInfo"],[29,"entryPointConversionSource",13,4],[30,"entryPointConversionApp",13,4],[31,"entryPointConversionDelaySeconds",3,4],[32,"disappearingMode",16,4,"proto.DisappearingMode"],[33,"actionLink",16,4,"proto.ActionLink"],[34,"groupSubject",13,4],[35,"parentGroupJid",13,4],[37,"trustBannerType",13,4],[38,"trustBannerAction",3,4],[39,"isSampled",12,4],[40,"groupMentions",16,1,"proto.GroupMention"],[41,"utm",16,4,"proto.ContextInfo.UTMInfo"],[43,"forwardedNewsletterMessageInfo",16,4,"proto.ContextInfo.ForwardedNewsletterMessageInfo"],[44,"businessMessageForwardInfo",16,4,"proto.ContextInfo.BusinessMessageForwardInfo"],[45,"smbClientCampaignId",13,4],[46,"smbServerCampaignId",13,4],[47,"dataSharingContext",16,4,"proto.ContextInfo.DataSharingContext"],[48,"alwaysShowAdAttribution",12,4],[49,"featureEligibilities",16,4,"proto.ContextInfo.FeatureEligibilities"],[50,"entryPointConversionExternalSource",13,4],[51,"entryPointConversionExternalMedium",13,4],[54,"ctwaSignals",13,4],[55,"ctwaPayload",14,4],[56,"forwardedAiBotMessageInfo",16,4,"proto.ForwardedAIBotMessageInfo"],[57,"statusAttributionType",15,4,"proto.ContextInfo.StatusAttributionType"],[58,"urlTrackingMap",16,4,"proto.UrlTrackingMap"],[59,"pairedMediaType",15,4,"proto.ContextInfo.PairedMediaType"],[60,"rankingVersion",3,4],[62,"memberLabel",16,4,"proto.MemberLabel"],[63,"isQuestion",12,4],[64,"statusSourceType",15,4,"proto.ContextInfo.StatusSourceType"],[65,"statusAttributions",16,1,"proto.StatusAttribution"],[66,"isGroupStatus",12,4],[67,"forwardOrigin",15,4,"proto.ContextInfo.ForwardOrigin"],[68,"questionReplyQuotedMessage",16,4,"proto.ContextInfo.QuestionReplyQuotedMessage"],[69,"statusAudienceMetadata",16,4,"proto.ContextInfo.StatusAudienceMetadata"],[70,"nonJidMentions",3,4],[71,"quotedType",15,4,"proto.ContextInfo.QuotedType"],[72,"botMessageSharingInfo",16,4,"proto.BotMessageSharingInfo"],[73,"isSpoiler",12,4],[74,"mediaDomainInfo",16,4,"proto.MediaDomainInfo"],[75,"partiallySelectedContent",16,4,"proto.ContextInfo.PartiallySelectedContent"],[76,"afterReadDuration",3,4],[77,"crossAppSource",15,4,"proto.ContextInfo.CrossAppSource"],[78,"businessInteractionPills",16,4,"proto.ContextInfo.BusinessInteractionPills"],[79,"posterStatusId",13,4],[80,"instagramThreadLink",16,4,"proto.ContextInfo.InstagramThreadLink"],[81,"aiProvenance",16,4,"proto.AIProvenance"],[82,"experienceIds",3,3],[83,"partnerDeepLinkToken",13,4],[84,"sourceExperienceId",3,4],[85,"sourceExperienceIds",3,3],[86,"foaMutualsSignature",14,4],[87,"forwardReachScore",8,4]],0,C=>{$lazy(C,"AdReplyInfo",()=>$M("proto.ContextInfo.AdReplyInfo",[[1,"advertiserName",13,4],[2,"mediaType",15,4,"proto.ContextInfo.AdReplyInfo.MediaType"],[16,"jpegThumbnail",14,4],[17,"caption",13,4]],0,C=>{$lazy(C,"MediaType",()=>$E(["NONE",0,"IMAGE",1,"VIDEO",2]));}));$lazy(C,"BusinessInteractionPills",()=>$M("proto.ContextInfo.BusinessInteractionPills",[[1,"businessJid",13,4],[2,"pills",16,1,"proto.ContextInfo.BusinessInteractionPills.Pill"],[3,"entryPoint",15,4,"proto.ContextInfo.BusinessInteractionPills.EntryPoint"],[4,"signedPayload",14,4],[5,"signatureEnvelope",16,4,"proto.BotSignatureVerificationMetadata"],[6,"unauthenticatedBusinessMetadata",16,4,"proto.ContextInfo.BusinessInteractionPills.UnauthenticatedBusinessMetadata"]],0,C=>{$lazy(C,"EntryPoint",()=>$E(["ENTRY_POINT_UNKNOWN",0,"P2P_LINK_SHARE",1,"CONTACT_CARD_SHARING",2,"PHONE_NUMBER",3,"STATUS",4,"IN_THREAD_CONTEXT_CARD",5]));$lazy(C,"Pill",()=>$M("proto.ContextInfo.BusinessInteractionPills.Pill",[[1,"pillType",15,4,"proto.ContextInfo.BusinessInteractionPills.PillType"],[2,"actionUrl",13,4]],0,0));$lazy(C,"PillType",()=>$E(["UNKNOWN",0,"VIEW_BUSINESS",1,"CHAT",2,"CALL",3,"CATALOG",4,"CHANNEL",5,"BOOK_APPOINTMENT",6,"OFFERS",7,"BESTSELLERS",8,"MENU",9,"ABOUT",10,"SHOP",11,"ORDER",12]));$lazy(C,"SignedPayload",()=>$M("proto.ContextInfo.BusinessInteractionPills.SignedPayload",[[1,"verifiedName",13,4],[2,"pills",16,1,"proto.ContextInfo.BusinessInteractionPills.Pill"]],0,0));$lazy(C,"UnauthenticatedBusinessMetadata",()=>$M("proto.ContextInfo.BusinessInteractionPills.UnauthenticatedBusinessMetadata",[[1,"businessName",13,4],[2,"businessCategory",13,4],[3,"businessIsOpen",12,4],[4,"businessIsOpenSnapshotMs",5,4]],0,0));}));$lazy(C,"BusinessMessageForwardInfo",()=>$M("proto.ContextInfo.BusinessMessageForwardInfo",[[1,"businessOwnerJid",13,4],[2,"originalMessageId",13,4]],0,0));$lazy(C,"CrossAppSource",()=>$E(["CROSS_APP_SOURCE_UNKNOWN",0,"CROSS_APP_SOURCE_INSTAGRAM",1,"CROSS_APP_SOURCE_FACEBOOK",2]));$lazy(C,"DataSharingContext",()=>$M("proto.ContextInfo.DataSharingContext",[[1,"showMmDisclosure",12,4],[2,"encryptedSignalTokenConsented",13,4],[3,"parameters",16,1,"proto.ContextInfo.DataSharingContext.Parameters"],[4,"dataSharingFlags",2,4]],0,C=>{$lazy(C,"DataSharingFlags",()=>$E(["SHOW_MM_DISCLOSURE_ON_CLICK",1,"SHOW_MM_DISCLOSURE_ON_READ",2]));$lazy(C,"Parameters",()=>$M("proto.ContextInfo.DataSharingContext.Parameters",[[1,"key",13,4],[2,"stringData",13,4],[3,"intData",5,4],[4,"floatData",1,4],[5,"contents",16,4,"proto.ContextInfo.DataSharingContext.Parameters"]],0,0));}));$lazy(C,"ExternalAdReplyInfo",()=>$M("proto.ContextInfo.ExternalAdReplyInfo",[[1,"title",13,4],[2,"body",13,4],[3,"mediaType",15,4,"proto.ContextInfo.ExternalAdReplyInfo.MediaType"],[4,"thumbnailUrl",13,4],[5,"mediaUrl",13,4],[6,"thumbnail",14,4],[7,"sourceType",13,4],[8,"sourceId",13,4],[9,"sourceUrl",13,4],[10,"containsAutoReply",12,4],[11,"renderLargerThumbnail",12,4],[12,"showAdAttribution",12,4],[13,"ctwaClid",13,4],[14,"ref",13,4],[15,"clickToWhatsappCall",12,4],[16,"adContextPreviewDismissed",12,4],[17,"sourceApp",13,4],[18,"automatedGreetingMessageShown",12,4],[19,"greetingMessageBody",13,4],[20,"ctaPayload",13,4],[21,"disableNudge",12,4],[22,"originalImageUrl",13,4],[23,"automatedGreetingMessageCtaType",13,4],[24,"wtwaAdFormat",12,4],[25,"adType",15,4,"proto.ContextInfo.ExternalAdReplyInfo.AdType"],[26,"wtwaWebsiteUrl",13,4],[27,"adPreviewUrl",13,4],[28,"containsCtwaFlowsAutoReply",12,4],[29,"agmThumbnailStrategy",2,4],[30,"agmTitleStrategy",2,4],[31,"agmSubtitleStrategy",2,4],[32,"agmHeaderInteractionStrategy",2,4],[33,"containsCtwaFlowsAutoLabel",12,4],[34,"productId",13,4],[35,"containsCtwaPromo",12,4],[36,"ctwaPromoResponseId",13,4],[37,"ctwaPromoOfferId",13,4],[38,"ctwaPromoAdEntryId",13,4],[39,"ctwaPromoResponseExpiresAtSeconds",6,4],[40,"ctwaPromoSchemaVersion",3,4],[41,"ctwaPromoAdgroupId",13,4]],0,C=>{$lazy(C,"AdType",()=>$E(["CTWA",0,"CAWC",1]));$lazy(C,"MediaType",()=>$E(["NONE",0,"IMAGE",1,"VIDEO",2]));}));$lazy(C,"FeatureEligibilities",()=>$M("proto.ContextInfo.FeatureEligibilities",[[1,"cannotBeReactedTo",12,4],[2,"cannotBeRanked",12,4],[3,"canRequestFeedback",12,4],[4,"canBeReshared",12,4],[5,"canReceiveMultiReact",12,4],[6,"canReceivePersonalizedQuickReplyEmojis",12,4]],0,0));$lazy(C,"ForwardOrigin",()=>$E(["UNKNOWN",0,"CHAT",1,"STATUS",2,"CHANNELS",3,"META_AI",4,"UGC",5]));$lazy(C,"ForwardedNewsletterMessageInfo",()=>$M("proto.ContextInfo.ForwardedNewsletterMessageInfo",[[1,"newsletterJid",13,4],[2,"serverMessageId",2,4],[3,"newsletterName",13,4],[4,"contentType",15,4,"proto.ContextInfo.ForwardedNewsletterMessageInfo.ContentType"],[5,"accessibilityText",13,4],[6,"profileName",13,4]],0,C=>{$lazy(C,"ContentType",()=>$E(["UPDATE",1,"UPDATE_CARD",2,"LINK_CARD",3]));}));$lazy(C,"InstagramThreadLink",()=>$M("proto.ContextInfo.InstagramThreadLink",[[1,"url",13,4]],0,0));$lazy(C,"PairedMediaType",()=>$E(["NOT_PAIRED_MEDIA",0,"SD_VIDEO_PARENT",1,"HD_VIDEO_CHILD",2,"SD_IMAGE_PARENT",3,"HD_IMAGE_CHILD",4,"MOTION_PHOTO_PARENT",5,"MOTION_PHOTO_CHILD",6,"HEVC_VIDEO_PARENT",7,"HEVC_VIDEO_CHILD",8,"AV1_VIDEO_PARENT",9,"AV1_VIDEO_CHILD",10,"STREAMED_VIDEO_PARENT",11,"STREAMED_VIDEO_CHILD",12,"ORIGINAL_VIDEO_CHILD",13,"ORIGINAL_IMAGE_CHILD",14,"STREAMED_HEVC_VIDEO_CHILD",15,"AVIF_IMAGE_CHILD",16]));$lazy(C,"PartiallySelectedContent",()=>$M("proto.ContextInfo.PartiallySelectedContent",[[1,"text",13,4]],0,0));$lazy(C,"QuestionReplyQuotedMessage",()=>$M("proto.ContextInfo.QuestionReplyQuotedMessage",[[1,"serverQuestionId",2,4],[2,"quotedQuestion",16,4,"proto.Message"],[3,"quotedResponse",16,4,"proto.Message"]],0,0));$lazy(C,"QuotedType",()=>$E(["EXPLICIT",0,"AUTO",1]));$lazy(C,"StatusAttributionType",()=>$E(["NONE",0,"RESHARED_FROM_MENTION",1,"RESHARED_FROM_POST",2,"RESHARED_FROM_POST_MANY_TIMES",3,"FORWARDED_FROM_STATUS",4]));$lazy(C,"StatusAudienceMetadata",()=>$M("proto.ContextInfo.StatusAudienceMetadata",[[1,"audienceType",15,4,"proto.ContextInfo.StatusAudienceMetadata.AudienceType"],[2,"listName",13,4],[3,"listEmoji",13,4],[4,"orgId",13,4]],0,C=>{$lazy(C,"AudienceType",()=>$E(["UNKNOWN",0,"CLOSE_FRIENDS",1,"CUSTOM_LIST",2,"ORG",3]));}));$lazy(C,"StatusSourceType",()=>$E(["IMAGE",0,"VIDEO",1,"GIF",2,"AUDIO",3,"TEXT",4,"MUSIC_STANDALONE",5]));$lazy(C,"UTMInfo",()=>$M("proto.ContextInfo.UTMInfo",[[1,"utmSource",13,4],[2,"utmCampaign",13,4]],0,0));}));
$lazy(proto,"Conversation",()=>$M("proto.Conversation",[[1,"id",13,0],[2,"messages",16,1,"proto.HistorySyncMsg"],[3,"newJid",13,4],[4,"oldJid",13,4],[5,"lastMsgTimestamp",6,4],[6,"unreadCount",3,4],[7,"readOnly",12,4],[8,"endOfHistoryTransfer",12,4],[9,"ephemeralExpiration",3,4],[10,"ephemeralSettingTimestamp",5,4],[11,"endOfHistoryTransferType",15,4,"proto.Conversation.EndOfHistoryTransferType"],[12,"conversationTimestamp",6,4],[13,"name",13,4],[14,"pHash",13,4],[15,"notSpam",12,4],[16,"archived",12,4],[17,"disappearingMode",16,4,"proto.DisappearingMode"],[18,"unreadMentionCount",3,4],[19,"markedAsUnread",12,4],[20,"participant",16,1,"proto.GroupParticipant"],[21,"tcToken",14,4],[22,"tcTokenTimestamp",6,4],[23,"contactPrimaryIdentityKey",14,4],[24,"pinned",3,4],[25,"muteEndTime",6,4],[26,"wallpaper",16,4,"proto.WallpaperSettings"],[27,"mediaVisibility",15,4,"proto.MediaVisibility"],[28,"tcTokenSenderTimestamp",6,4],[29,"suspended",12,4],[30,"terminated",12,4],[31,"createdAt",6,4],[32,"createdBy",13,4],[33,"description",13,4],[34,"support",12,4],[35,"isParentGroup",12,4],[36,"isDefaultSubgroup",12,4],[37,"parentGroupId",13,4],[38,"displayName",13,4],[39,"pnJid",13,4],[40,"shareOwnPn",12,4],[41,"pnhDuplicateLidThread",12,4],[42,"lidJid",13,4],[43,"username",13,4],[44,"lidOriginType",13,4],[45,"commentsCount",3,4],[46,"locked",12,4],[47,"systemMessageToInsert",15,4,"proto.PrivacySystemMessage"],[48,"capiCreatedGroup",12,4],[49,"accountLid",13,4],[50,"limitSharing",12,4],[51,"limitSharingSettingTimestamp",5,4],[52,"limitSharingTrigger",15,4,"proto.LimitSharing.TriggerType"],[53,"limitSharingInitiatedByMe",12,4],[54,"maibaAiThreadEnabled",12,4],[55,"isMarketingMessageThread",12,4],[56,"isSenderNewAccount",12,4],[57,"afterReadDuration",3,4],[58,"isSenderSuspicious",12,4],[59,"appealStatus",15,4,"proto.Conversation.GroupAppealStatus"],[60,"appealUpdateTime",6,4],[61,"authAgentParentCompanyName",13,4],[62,"authAgentObaPhoneNumber",13,4],[63,"identityVerification",16,4,"proto.IdentityVerificationState"],[64,"acp2Setting",16,4,"proto.ACP2Setting"],[65,"acp2HistoryWithheld",12,4],[66,"groupRootKeys",16,1,"proto.GroupRootKey"],[67,"isWorkGroup",12,4],[68,"nonE2EeType",2,4],[69,"contactAccountEncryptionAttestationType",15,4,"proto.NonE2EEAttestation.AccountType"],[70,"unreadReplyToMyMessageCount",3,4],[71,"draft",16,4,"proto.ConversationDraft"]],0,C=>{$lazy(C,"EndOfHistoryTransferType",()=>$E(["COMPLETE_BUT_MORE_MESSAGES_REMAIN_ON_PRIMARY",0,"COMPLETE_AND_NO_MORE_MESSAGE_REMAIN_ON_PRIMARY",1,"COMPLETE_ON_DEMAND_SYNC_BUT_MORE_MSG_REMAIN_ON_PRIMARY",2,"COMPLETE_ON_DEMAND_SYNC_WITH_MORE_MSG_ON_PRIMARY_BUT_NO_ACCESS",3]));$lazy(C,"GroupAppealStatus",()=>$E(["NO_APPEAL",0,"APPEAL_IN_REVIEW",1,"APPEAL_APPROVED",2,"APPEAL_REJECTED",3]));}));
$lazy(proto,"ConversationDraft",()=>$M("proto.ConversationDraft",[[1,"content",16,4,"proto.Message"],[2,"editTimestampMs",5,4],[3,"editorDeviceId",3,4]],0,0));
$lazy(proto,"DeviceCapabilities",()=>$M("proto.DeviceCapabilities",[[1,"chatLockSupportLevel",15,4,"proto.DeviceCapabilities.ChatLockSupportLevel"],[2,"lidMigration",16,4,"proto.DeviceCapabilities.LIDMigration"],[3,"businessBroadcast",16,4,"proto.DeviceCapabilities.BusinessBroadcast"],[4,"userHasAvatar",16,4,"proto.DeviceCapabilities.UserHasAvatar"],[5,"memberNameTagPrimarySupport",15,4,"proto.DeviceCapabilities.MemberNameTagPrimarySupport"],[6,"aiThread",16,4,"proto.DeviceCapabilities.AiThread"],[7,"aiFbidMigration",16,4,"proto.DeviceCapabilities.AiFbidMigration"],[8,"bizAiSettingsSync",16,4,"proto.DeviceCapabilities.BizAiSettingsSync"],[9,"contactRefresh",16,4,"proto.DeviceCapabilities.ContactRefresh"],[10,"reverseHistorySync",16,4,"proto.DeviceCapabilities.ReverseHistorySync"],[11,"newsletterChatsMigration",16,4,"proto.DeviceCapabilities.NewsletterChatsMigration"],[12,"hostWriteMutationSupport",16,4,"proto.DeviceCapabilities.HostWriteMutationSupport"],[13,"bizAiWebOnboarding",16,4,"proto.DeviceCapabilities.BizAiWebOnboarding"],[14,"phoneNumberSharing",16,4,"proto.DeviceCapabilities.PhoneNumberSharing"],[15,"recentConversationsOnDemand",16,4,"proto.DeviceCapabilities.RecentConversationsOnDemand"],[16,"aiMuseJarvisGzip",16,4,"proto.DeviceCapabilities.AiMuseJarvisGzip"],[17,"draftSync",16,4,"proto.DeviceCapabilities.DraftSync"]],0,C=>{$lazy(C,"AiFbidMigration",()=>$M("proto.DeviceCapabilities.AiFbidMigration",[[1,"chatDbMigrationTimestamp",6,4],[2,"supportVersion",3,4]],0,0));$lazy(C,"AiMuseJarvisGzip",()=>$M("proto.DeviceCapabilities.AiMuseJarvisGzip",[[1,"supportVersion",3,4]],0,0));$lazy(C,"AiThread",()=>$M("proto.DeviceCapabilities.AiThread",[[1,"supportLevel",15,4,"proto.DeviceCapabilities.AiThread.SupportLevel"]],0,C=>{$lazy(C,"SupportLevel",()=>$E(["NONE",0,"INFRA",1,"FULL",2]));}));$lazy(C,"BizAiSettingsSync",()=>$M("proto.DeviceCapabilities.BizAiSettingsSync",[[1,"handoffRemovalTimingEnabled",12,4]],0,0));$lazy(C,"BizAiWebOnboarding",()=>$M("proto.DeviceCapabilities.BizAiWebOnboarding",[[1,"version",3,4]],0,0));$lazy(C,"BusinessBroadcast",()=>$M("proto.DeviceCapabilities.BusinessBroadcast",[[1,"importListEnabled",12,4],[2,"companionSupportEnabled",12,4],[3,"campaignSyncEnabled",12,4],[4,"insightsSyncEnabled",12,4],[5,"recipientLimit",2,4],[6,"proCompanionSupportEnabled",12,4]],0,0));$lazy(C,"ChatLockSupportLevel",()=>$E(["NONE",0,"MINIMAL",1,"FULL",2]));$lazy(C,"ContactRefresh",()=>$M("proto.DeviceCapabilities.ContactRefresh",[[1,"refreshSupported",12,4]],0,0));$lazy(C,"DraftSync",()=>$M("proto.DeviceCapabilities.DraftSync",[[1,"version",3,4]],0,0));$lazy(C,"HostWriteMutationSupport",()=>$M("proto.DeviceCapabilities.HostWriteMutationSupport",[[1,"mutationNames",13,1]],0,0));$lazy(C,"LIDMigration",()=>$M("proto.DeviceCapabilities.LIDMigration",[[1,"chatDbMigrationTimestamp",6,4]],0,0));$lazy(C,"MemberNameTagPrimarySupport",()=>$E(["DISABLED",0,"RECEIVER_ENABLED",1,"SENDER_ENABLED",2]));$lazy(C,"NewsletterChatsMigration",()=>$M("proto.DeviceCapabilities.NewsletterChatsMigration",[[1,"effectiveMigrated",12,4],[2,"countdownEndsAt",5,4],[3,"rolledBack",12,4],[4,"channelsFolder",12,4]],0,0));$lazy(C,"PhoneNumberSharing",()=>$M("proto.DeviceCapabilities.PhoneNumberSharing",[[1,"phoneSharingSupported",12,4]],0,0));$lazy(C,"RecentConversationsOnDemand",()=>$M("proto.DeviceCapabilities.RecentConversationsOnDemand",[[1,"supported",12,4]],0,0));$lazy(C,"ReverseHistorySync",()=>$M("proto.DeviceCapabilities.ReverseHistorySync",[[1,"enabledProducts",15,3,"proto.DeviceCapabilities.ReverseHistorySync.Product"]],0,C=>{$lazy(C,"Product",()=>$E(["PRODUCT_UNSPECIFIED",0,"HATCH",1]));}));$lazy(C,"UserHasAvatar",()=>$M("proto.DeviceCapabilities.UserHasAvatar",[[1,"userHasAvatar",12,4]],0,0));}));
$lazy(proto,"DeviceConsistencyCodeMessage",()=>$M("proto.DeviceConsistencyCodeMessage",[[1,"generation",3,4],[2,"signature",14,4]],0,0));
$lazy(proto,"DeviceListMetadata",()=>$M("proto.DeviceListMetadata",[[1,"senderKeyHash",14,4],[2,"senderTimestamp",6,4],[3,"senderKeyIndexes",3,3],[4,"senderAccountType",15,4,"proto.ADVEncryptionType"],[5,"receiverAccountType",15,4,"proto.ADVEncryptionType"],[8,"recipientKeyHash",14,4],[9,"recipientTimestamp",6,4],[10,"recipientKeyIndexes",3,3]],0,0));
$lazy(proto,"DeviceProps",()=>$M("proto.DeviceProps",[[1,"os",13,4],[2,"version",16,4,"proto.DeviceProps.AppVersion"],[3,"platformType",15,4,"proto.DeviceProps.PlatformType"],[4,"requireFullSync",12,4],[5,"historySyncConfig",16,4,"proto.DeviceProps.HistorySyncConfig"],[6,"deviceName",13,4]],0,C=>{$lazy(C,"AppVersion",()=>$M("proto.DeviceProps.AppVersion",[[1,"primary",3,4],[2,"secondary",3,4],[3,"tertiary",3,4],[4,"quaternary",3,4],[5,"quinary",3,4]],0,0));$lazy(C,"HistorySyncConfig",()=>$M("proto.DeviceProps.HistorySyncConfig",[[1,"fullSyncDaysLimit",3,4],[2,"fullSyncSizeMbLimit",3,4],[3,"storageQuotaMb",3,4],[4,"inlineInitialPayloadInE2EeMsg",12,4],[5,"recentSyncDaysLimit",3,4],[6,"supportCallLogHistory",12,4],[7,"supportBotUserAgentChatHistory",12,4],[8,"supportCagReactionsAndPolls",12,4],[9,"supportBizHostedMsg",12,4],[10,"supportRecentSyncChunkMessageCountTuning",12,4],[11,"supportHostedGroupMsg",12,4],[12,"supportFbidBotChatHistory",12,4],[13,"supportAddOnHistorySyncMigration",12,4],[14,"supportMessageAssociation",12,4],[15,"supportGroupHistory",12,4],[16,"onDemandReady",12,4],[17,"supportGuestChat",12,4],[18,"completeOnDemandReady",12,4],[19,"thumbnailSyncDaysLimit",3,4],[20,"initialSyncMaxMessagesPerChat",3,4],[21,"supportManusHistory",12,4],[22,"supportHatchHistory",12,4],[23,"supportedBotChannelFbids",13,1],[24,"supportInlineContacts",12,4],[25,"supportNewsletter",12,4],[26,"supportUniversalReachChat",12,4],[28,"supportOmittedConversationMetadata",12,4],[29,"supportDraftSync",12,4]],0,0));$lazy(C,"PlatformType",()=>$E(["UNKNOWN",0,"CHROME",1,"FIREFOX",2,"IE",3,"OPERA",4,"SAFARI",5,"EDGE",6,"DESKTOP",7,"IPAD",8,"ANDROID_TABLET",9,"OHANA",10,"ALOHA",11,"CATALINA",12,"TCL_TV",13,"IOS_PHONE",14,"IOS_CATALYST",15,"ANDROID_PHONE",16,"ANDROID_AMBIGUOUS",17,"WEAR_OS",18,"AR_WRIST",19,"AR_DEVICE",20,"UWP",21,"VR",22,"CLOUD_API",23,"SMARTGLASSES",24,"WAIL",25,"WASS",26,"BUSINESS_BACK_OFFICE",27,"WAIL_WAI",28,"WAIL_ALEXA",29,"AUTOMOTIVE",30]));}));
$lazy(proto,"DisappearingMode",()=>$M("proto.DisappearingMode",[[1,"initiator",15,4,"proto.DisappearingMode.Initiator"],[2,"trigger",15,4,"proto.DisappearingMode.Trigger"],[3,"initiatorDeviceJid",13,4],[4,"initiatedByMe",12,4]],0,C=>{$lazy(C,"Initiator",()=>$E(["CHANGED_IN_CHAT",0,"INITIATED_BY_ME",1,"INITIATED_BY_OTHER",2,"BIZ_UPGRADE_FB_HOSTING",3]));$lazy(C,"Trigger",()=>$E(["UNKNOWN",0,"CHAT_SETTING",1,"ACCOUNT_SETTING",2,"BULK_CHANGE",3,"BIZ_SUPPORTS_FB_HOSTING",4,"UNKNOWN_GROUPS",5]));}));
$lazy(proto,"DraftMessageSync",()=>$M("proto.DraftMessageSync",[[1,"chatJid",13,4],[2,"altChatJid",13,4],[3,"action",15,4,"proto.DraftMessageSync.Action"],[4,"editTimestampMs",5,4],[5,"draft",16,4,"proto.Message"],[6,"clearReason",15,4,"proto.DraftMessageSync.ClearReason"]],0,C=>{$lazy(C,"Action",()=>$E(["ACTION_UNKNOWN",0,"SET",1,"CLEAR",2]));$lazy(C,"ClearReason",()=>$E(["CLEAR_REASON_UNKNOWN",0,"USER_CLEARED",1,"SENT",2,"CHAT_LOCKED",3,"REPLACED_BY_NON_TEXT",4]));}));
$lazy(proto,"EmbeddedContent",()=>$M("proto.EmbeddedContent",[[1,"embeddedMessage",16,0,"proto.EmbeddedMessage"],[2,"embeddedMusic",16,0,"proto.EmbeddedMusic"]],["content",["embeddedMessage","embeddedMusic"]],0));
$lazy(proto,"EmbeddedMessage",()=>$M("proto.EmbeddedMessage",[[1,"stanzaId",13,4],[2,"message",16,4,"proto.Message"]],0,0));
$lazy(proto,"EmbeddedMusic",()=>$M("proto.EmbeddedMusic",[[1,"musicContentMediaId",13,4],[2,"songId",13,4],[3,"author",13,4],[4,"title",13,4],[5,"artworkDirectPath",13,4],[6,"artworkSha256",14,4],[7,"artworkEncSha256",14,4],[8,"artistAttribution",13,4],[9,"countryBlocklist",14,4],[10,"isExplicit",12,4],[11,"artworkMediaKey",14,4],[12,"musicSongStartTimeInMs",5,4],[13,"derivedContentStartTimeInMs",5,4],[14,"overlapDurationInMs",5,4]],0,0));
$lazy(proto,"EncryptedPairingRequest",()=>$M("proto.EncryptedPairingRequest",[[1,"encryptedPayload",14,4],[2,"iv",14,4]],0,0));
$lazy(proto,"EphemeralSetting",()=>$M("proto.EphemeralSetting",[[1,"duration",9,4],[2,"timestamp",11,4]],0,0));
$lazy(proto,"EventAdditionalMetadata",()=>$M("proto.EventAdditionalMetadata",[[1,"isStale",12,4]],0,0));
$lazy(proto,"EventInviteAdditionalMetadata",()=>$M("proto.EventInviteAdditionalMetadata",[[1,"isUpdated",12,4],[2,"selfAccessStatus",15,4,"proto.EventInviteAdditionalMetadata.AccessStatus"],[3,"selfRsvpStatus",15,4,"proto.EventInviteAdditionalMetadata.RsvpStatus"],[4,"selfAdditionalGuestCount",3,4],[5,"selfInviteeLastUpdatedTsUsec",5,4]],0,C=>{$lazy(C,"AccessStatus",()=>$E(["ACCESS_STATUS_UNKNOWN",0,"HAS_ACCESS",1,"LEFT_EVENT",2,"REMOVED_FROM_INVITE_LIST",3,"UNAVAILABLE",4]));$lazy(C,"RsvpStatus",()=>$E(["RSVP_STATUS_UNKNOWN",0,"GOING",1,"NOT_GOING",2,"MAYBE",3,"NO_RESPONSE",4]));}));
$lazy(proto,"EventResponse",()=>$M("proto.EventResponse",[[1,"eventResponseMessageKey",16,4,"proto.MessageKey"],[2,"timestampMs",5,4],[3,"eventResponseMessage",16,4,"proto.Message.EventResponseMessage"],[4,"unread",12,4]],0,0));
$lazy(proto,"ExitCode",()=>$M("proto.ExitCode",[[1,"code",6,4],[2,"text",13,4]],0,0));
$lazy(proto,"ExternalBlobReference",()=>$M("proto.ExternalBlobReference",[[1,"mediaKey",14,4],[2,"directPath",13,4],[3,"handle",13,4],[4,"fileSizeBytes",6,4],[5,"fileSha256",14,4],[6,"fileEncSha256",14,4]],0,0));
$lazy(proto,"Field",()=>$M("proto.Field",[[1,"minVersion",3,4],[2,"maxVersion",3,4],[4,"isMessage",12,4],[5,"subfield",17,0,"proto.Field",4099]],0,0));
$lazy(proto,"ForwardedAIBotMessageInfo",()=>$M("proto.ForwardedAIBotMessageInfo",[[1,"botName",13,4],[2,"botJid",13,4],[3,"creatorName",13,4]],0,0));
$lazy(proto,"GlobalSettings",()=>$M("proto.GlobalSettings",[[1,"lightThemeWallpaper",16,4,"proto.WallpaperSettings"],[2,"mediaVisibility",15,4,"proto.MediaVisibility"],[3,"darkThemeWallpaper",16,4,"proto.WallpaperSettings"],[4,"autoDownloadWiFi",16,4,"proto.AutoDownloadSettings"],[5,"autoDownloadCellular",16,4,"proto.AutoDownloadSettings"],[6,"autoDownloadRoaming",16,4,"proto.AutoDownloadSettings"],[7,"showIndividualNotificationsPreview",12,4],[8,"showGroupNotificationsPreview",12,4],[9,"disappearingModeDuration",2,4],[10,"disappearingModeTimestamp",5,4],[11,"avatarUserSettings",16,4,"proto.AvatarUserSettings"],[12,"fontSize",2,4],[13,"securityNotifications",12,4],[14,"autoUnarchiveChats",12,4],[15,"videoQualityMode",2,4],[16,"photoQualityMode",2,4],[17,"individualNotificationSettings",16,4,"proto.NotificationSettings"],[18,"groupNotificationSettings",16,4,"proto.NotificationSettings"],[19,"chatLockSettings",16,4,"proto.ChatLockSettings"],[20,"chatDbLidMigrationTimestamp",5,4]],0,0));
$lazy(proto,"GroupHistoryBundleInfo",()=>$M("proto.GroupHistoryBundleInfo",[[1,"deprecatedMessageHistoryBundle",16,4,"proto.Message.MessageHistoryBundle"],[2,"processState",15,4,"proto.GroupHistoryBundleInfo.ProcessState"]],0,C=>{$lazy(C,"ProcessState",()=>$E(["NOT_INJECTED",0,"INJECTED",1,"INJECTED_PARTIAL",2,"INJECTION_FAILED",3,"INJECTION_FAILED_NO_RETRY",4,"DEDUPED",5]));}));
$lazy(proto,"GroupHistoryIndividualMessageInfo",()=>$M("proto.GroupHistoryIndividualMessageInfo",[[1,"bundleMessageKey",16,4,"proto.MessageKey"],[2,"editedAfterReceivedAsHistory",12,4]],0,0));
$lazy(proto,"GroupMention",()=>$M("proto.GroupMention",[[1,"groupJid",13,4],[2,"groupSubject",13,4]],0,0));
$lazy(proto,"GroupParticipant",()=>$M("proto.GroupParticipant",[[1,"userJid",13,0],[2,"rank",15,4,"proto.GroupParticipant.Rank"],[3,"memberLabel",16,4,"proto.MemberLabel"]],0,C=>{$lazy(C,"Rank",()=>$E(["REGULAR",0,"ADMIN",1,"SUPERADMIN",2]));}));
$lazy(proto,"GroupRootKey",()=>$M("proto.GroupRootKey",[[1,"keyId",13,4],[2,"rootKey",14,4],[3,"isCurrent",12,4],[4,"createdTimestampMs",5,4],[5,"keySource",15,4,"proto.GroupRootKey.KeySource"]],0,C=>{$lazy(C,"KeySource",()=>$E(["UNKNOWN",0,"TRUSTED",1,"MEMBER",2]));}));
$lazy(proto,"GroupRootKeyRequest",()=>$M("proto.GroupRootKeyRequest",[[1,"keyId",13,4]],0,0));
$lazy(proto,"GroupRootKeyShare",()=>$M("proto.GroupRootKeyShare",[[1,"keys",16,1,"proto.GroupRootKeyShareEntry"]],0,0));
$lazy(proto,"GroupRootKeyShareEntry",()=>$M("proto.GroupRootKeyShareEntry",[[1,"groupRootKey",14,4],[2,"keyId",13,4],[4,"createdTimestampMs",5,4]],0,0));
$lazy(proto,"HandshakeMessage",()=>$M("proto.HandshakeMessage",[[2,"clientHello",16,4,"proto.HandshakeMessage.ClientHello"],[3,"serverHello",16,4,"proto.HandshakeMessage.ServerHello"],[4,"clientFinish",16,4,"proto.HandshakeMessage.ClientFinish"]],0,C=>{$lazy(C,"ClientFinish",()=>$M("proto.HandshakeMessage.ClientFinish",[[1,"static",14,4],[2,"payload",14,4],[3,"extendedCiphertext",14,4],[4,"paddedBytes",14,4],[5,"simulateXxkemFs",12,4]],0,0));$lazy(C,"ClientHello",()=>$M("proto.HandshakeMessage.ClientHello",[[1,"ephemeral",14,4],[2,"static",14,4],[3,"payload",14,4],[4,"useExtended",12,4],[5,"extendedCiphertext",14,4],[6,"paddedBytes",14,4],[7,"sendServerHelloPaddedBytes",12,4],[8,"simulateXxkemFs",12,4],[9,"pqMode",15,4,"proto.HandshakeMessage.HandshakePqMode"],[10,"extendedEphemeral",14,4],[12,"serverAuthProfile",15,4,"proto.CertChain.NoiseCertificate.Details.CertificateProfile"]],0,0));$lazy(C,"HandshakePqMode",()=>$E(["HANDSHAKE_PQ_MODE_UNKNOWN",0,"XXKEM",1,"XXKEM_FS",2,"XXKEM_EPH",9,"WA_CLASSICAL",3,"WA_PQ",4,"IKKEM",5,"IKKEM_FS",6,"XXKEM_2",7,"IKKEM_2",8]));$lazy(C,"ServerHello",()=>$M("proto.HandshakeMessage.ServerHello",[[1,"ephemeral",14,4],[2,"static",14,4],[3,"payload",14,4],[4,"extendedStatic",14,4],[5,"paddingBytes",14,4],[6,"extendedCiphertext",14,4]],0,0));}));
$lazy(proto,"HatchMetadataSync",()=>$M("proto.HatchMetadataSync",[[1,"data",14,4],[2,"timestampMs",5,4],[3,"requestId",13,4]],0,0));
$lazy(proto,"HistorySync",()=>$M("proto.HistorySync",[[1,"syncType",15,0,"proto.HistorySync.HistorySyncType"],[2,"conversations",16,1,"proto.Conversation"],[3,"statusV3Messages",16,1,"proto.WebMessageInfo"],[5,"chunkOrder",3,4],[6,"progress",3,4],[7,"pushnames",16,1,"proto.Pushname"],[8,"globalSettings",16,4,"proto.GlobalSettings"],[9,"threadIdUserSecret",14,4],[10,"threadDsTimeframeOffset",3,4],[11,"recentStickers",16,1,"proto.StickerMetadata"],[12,"pastParticipants",16,1,"proto.PastParticipants"],[13,"callLogRecords",16,1,"proto.CallLogRecord"],[14,"aiWaitListState",15,4,"proto.HistorySync.BotAIWaitListState"],[15,"phoneNumberToLidMappings",16,1,"proto.PhoneNumberToLIDMapping"],[16,"companionMetaNonce",13,4],[17,"shareableChatIdentifierEncryptionKey",14,4],[18,"accounts",16,1,"proto.Account"],[19,"nctSalt",14,4],[20,"inlineContacts",16,1,"proto.InlineContact"],[21,"inlineContactsProvided",12,4],[22,"favoriteStickers",16,1,"proto.StickerMetadata"],[25,"omittedConversationMetadata",16,4,"proto.OmittedConversationMetadata"],[26,"omittedConversationMetadataSnapshotId",13,4],[27,"spieKey",14,4],[33,"chatModeFutureProofStates",16,1,"proto.ChatModeFutureProofState"]],0,C=>{$lazy(C,"BotAIWaitListState",()=>$E(["IN_WAITLIST",0,"AI_AVAILABLE",1]));$lazy(C,"HistorySyncType",()=>$E(["INITIAL_BOOTSTRAP",0,"INITIAL_STATUS_V3",1,"FULL",2,"RECENT",3,"PUSH_NAME",4,"NON_BLOCKING_DATA",5,"ON_DEMAND",6,"RECENT_CONVERSATIONS_ON_DEMAND",9]));}));
$lazy(proto,"HistorySyncMsg",()=>$M("proto.HistorySyncMsg",[[1,"message",16,4,"proto.WebMessageInfo"],[2,"msgOrderId",6,4]],0,0));
$lazy(proto,"HydratedTemplateButton",()=>$M("proto.HydratedTemplateButton",[[1,"quickReplyButton",16,0,"proto.HydratedTemplateButton.HydratedQuickReplyButton"],[2,"urlButton",16,0,"proto.HydratedTemplateButton.HydratedURLButton"],[3,"callButton",16,0,"proto.HydratedTemplateButton.HydratedCallButton"],[4,"index",3,4]],["hydratedButton",["quickReplyButton","urlButton","callButton"]],C=>{$lazy(C,"HydratedCallButton",()=>$M("proto.HydratedTemplateButton.HydratedCallButton",[[1,"displayText",13,4],[2,"phoneNumber",13,4]],0,0));$lazy(C,"HydratedQuickReplyButton",()=>$M("proto.HydratedTemplateButton.HydratedQuickReplyButton",[[1,"displayText",13,4],[2,"id",13,4]],0,0));$lazy(C,"HydratedURLButton",()=>$M("proto.HydratedTemplateButton.HydratedURLButton",[[1,"displayText",13,4],[2,"url",13,4],[3,"consentedUsersUrl",13,4],[4,"webviewPresentation",15,4,"proto.HydratedTemplateButton.HydratedURLButton.WebviewPresentationType"]],0,C=>{$lazy(C,"WebviewPresentationType",()=>$E(["FULL",1,"TALL",2,"COMPACT",3]));}));}));
$lazy(proto,"IdentityKeyPairStructure",()=>$M("proto.IdentityKeyPairStructure",[[1,"publicKey",14,4],[2,"privateKey",14,4]],0,0));
$lazy(proto,"IdentityVerificationState",()=>$M("proto.IdentityVerificationState",[[1,"verified",12,4],[2,"actionSeq",6,4]],0,0));
$lazy(proto,"InThreadSurveyMetadata",()=>$M("proto.InThreadSurveyMetadata",[[1,"tessaSessionId",13,4],[2,"simonSessionId",13,4],[3,"simonSurveyId",13,4],[4,"tessaRootId",13,4],[5,"requestId",13,4],[6,"tessaEvent",13,4],[7,"invitationHeaderText",13,4],[8,"invitationBodyText",13,4],[9,"invitationCtaText",13,4],[10,"invitationCtaUrl",13,4],[11,"surveyTitle",13,4],[12,"questions",16,1,"proto.InThreadSurveyMetadata.InThreadSurveyQuestion"],[13,"surveyContinueButtonText",13,4],[14,"surveySubmitButtonText",13,4],[15,"privacyStatementFull",13,4],[16,"privacyStatementParts",16,1,"proto.InThreadSurveyMetadata.InThreadSurveyPrivacyStatementPart"],[17,"feedbackToastText",13,4],[18,"startQuestionIndex",2,4]],0,C=>{$lazy(C,"InThreadSurveyOption",()=>$M("proto.InThreadSurveyMetadata.InThreadSurveyOption",[[1,"stringValue",13,4],[2,"numericValue",3,4],[3,"textTranslated",13,4]],0,0));$lazy(C,"InThreadSurveyPrivacyStatementPart",()=>$M("proto.InThreadSurveyMetadata.InThreadSurveyPrivacyStatementPart",[[1,"text",13,4],[2,"url",13,4]],0,0));$lazy(C,"InThreadSurveyQuestion",()=>$M("proto.InThreadSurveyMetadata.InThreadSurveyQuestion",[[1,"questionText",13,4],[2,"questionId",13,4],[3,"questionOptions",16,1,"proto.InThreadSurveyMetadata.InThreadSurveyOption"]],0,0));}));
$lazy(proto,"InlineContact",()=>$M("proto.InlineContact",[[1,"pnJid",13,4],[2,"lidJid",13,4],[3,"fullName",13,4],[4,"firstName",13,4],[5,"username",13,4]],0,0));
$lazy(proto,"InteractiveAnnotation",()=>$M("proto.InteractiveAnnotation",[[1,"polygonVertices",16,1,"proto.Point"],[2,"location",16,0,"proto.Location"],[3,"newsletter",16,0,"proto.ContextInfo.ForwardedNewsletterMessageInfo"],[4,"shouldSkipConfirmation",12,4],[5,"embeddedContent",16,4,"proto.EmbeddedContent"],[6,"embeddedAction",12,0],[7,"tapAction",16,0,"proto.TapLinkAction"],[8,"statusLinkType",15,4,"proto.InteractiveAnnotation.StatusLinkType"],[9,"pixKey",16,0,"proto.StatusPixKey"],[10,"sticker",16,0,"proto.Message.StickerMessage"]],["action",["location","newsletter","embeddedAction","tapAction","pixKey","sticker"]],C=>{$lazy(C,"StatusLinkType",()=>$E(["RASTERIZED_LINK_PREVIEW",1,"RASTERIZED_LINK_TRUNCATED",2,"RASTERIZED_LINK_FULL_URL",3]));}));
$lazy(proto,"InteractiveMessageAdditionalMetadata",()=>$M("proto.InteractiveMessageAdditionalMetadata",[[1,"isGalaxyFlowCompleted",12,4]],0,0));
$lazy(proto,"KeepInChat",()=>$M("proto.KeepInChat",[[1,"keepType",15,4,"proto.KeepType"],[2,"serverTimestamp",5,4],[3,"key",16,4,"proto.MessageKey"],[4,"deviceJid",13,4],[5,"clientTimestampMs",5,4],[6,"serverTimestampMs",5,4]],0,0));
$lazy(proto,"KeepType",()=>$E(["UNKNOWN",0,"KEEP_FOR_ALL",1,"UNDO_KEEP_FOR_ALL",2]));
$lazy(proto,"KeyExchangeMessage",()=>$M("proto.KeyExchangeMessage",[[1,"id",3,4],[2,"baseKey",14,4],[3,"ratchetKey",14,4],[4,"identityKey",14,4],[5,"baseKeySignature",14,4]],0,0));
$lazy(proto,"KeyId",()=>$M("proto.KeyId",[[1,"id",14,4]],0,0));
$lazy(proto,"LIDMigrationMappingSyncMessage",()=>$M("proto.LIDMigrationMappingSyncMessage",[[1,"encodedMappingPayload",14,4]],0,0));
$lazy(proto,"LegacyMessage",()=>$M("proto.LegacyMessage",[[1,"eventResponseMessage",16,4,"proto.Message.EventResponseMessage"],[2,"pollVote",16,4,"proto.Message.PollVoteMessage"]],0,0));
$lazy(proto,"LimitSharing",()=>$M("proto.LimitSharing",[[1,"sharingLimited",12,4],[2,"trigger",15,4,"proto.LimitSharing.TriggerType"],[3,"limitSharingSettingTimestamp",5,4],[4,"initiatedByMe",12,4]],0,C=>{$lazy(C,"TriggerType",()=>$E(["UNKNOWN",0,"CHAT_SETTING",1,"BIZ_SUPPORTS_FB_HOSTING",2,"UNKNOWN_GROUP",3]));}));
$lazy(proto,"LocalizedName",()=>$M("proto.LocalizedName",[[1,"lg",13,4],[2,"lc",13,4],[3,"verifiedName",13,4]],0,0));
$lazy(proto,"Location",()=>$M("proto.Location",[[1,"degreesLatitude",0,4],[2,"degreesLongitude",0,4],[3,"name",13,4]],0,0));
$lazy(proto,"MediaData",()=>$M("proto.MediaData",[[1,"localPath",13,4]],0,0));
$lazy(proto,"MediaDomainInfo",()=>$M("proto.MediaDomainInfo",[[1,"mediaKeyDomain",15,4,"proto.MediaKeyDomain"],[2,"e2EeMediaKey",14,4]],0,0));
$lazy(proto,"MediaKeyDomain",()=>$E(["MEDIA_KEY_DOMAIN_UNKNOWN",0,"MEDIA_KEY_DOMAIN_E2EE",1,"MEDIA_KEY_DOMAIN_NON_E2EE",2]));
$lazy(proto,"MediaNotifyMessage",()=>$M("proto.MediaNotifyMessage",[[1,"expressPathUrl",13,4],[2,"fileEncSha256",14,4],[3,"fileLength",6,4]],0,0));
$lazy(proto,"MediaRetryNotification",()=>$M("proto.MediaRetryNotification",[[1,"stanzaId",13,4],[2,"directPath",13,4],[3,"result",15,4,"proto.MediaRetryNotification.ResultType"],[4,"messageSecret",14,4]],0,C=>{$lazy(C,"ResultType",()=>$E(["GENERAL_ERROR",0,"SUCCESS",1,"NOT_FOUND",2,"DECRYPTION_ERROR",3]));}));
$lazy(proto,"MediaVisibility",()=>$E(["DEFAULT",0,"OFF",1,"ON",2]));
$lazy(proto,"MemberLabel",()=>$M("proto.MemberLabel",[[1,"label",13,4],[2,"labelTimestamp",5,4],[3,"showAdminBadge",12,4]],0,0));
$lazy(proto,"MembershipFormKeyFingerprintVerification",()=>$M("proto.MembershipFormKeyFingerprintVerification",[[1,"requestId",13,4],[2,"keyId",13,4],[3,"keyFingerprint",14,4]],0,0));
$lazy(proto,"Message",()=>$M("proto.Message",[[1,"conversation",13,4],[2,"senderKeyDistributionMessage",16,4,"proto.Message.SenderKeyDistributionMessage"],[3,"imageMessage",16,4,"proto.Message.ImageMessage"],[4,"contactMessage",16,4,"proto.Message.ContactMessage"],[5,"locationMessage",16,4,"proto.Message.LocationMessage"],[6,"extendedTextMessage",16,4,"proto.Message.ExtendedTextMessage"],[7,"documentMessage",16,4,"proto.Message.DocumentMessage"],[8,"audioMessage",16,4,"proto.Message.AudioMessage"],[9,"videoMessage",16,4,"proto.Message.VideoMessage"],[10,"call",16,4,"proto.Message.Call"],[11,"chat",16,4,"proto.Message.Chat"],[12,"protocolMessage",16,4,"proto.Message.ProtocolMessage"],[13,"contactsArrayMessage",16,4,"proto.Message.ContactsArrayMessage"],[14,"highlyStructuredMessage",16,4,"proto.Message.HighlyStructuredMessage"],[15,"fastRatchetKeySenderKeyDistributionMessage",16,4,"proto.Message.SenderKeyDistributionMessage"],[16,"sendPaymentMessage",16,4,"proto.Message.SendPaymentMessage"],[18,"liveLocationMessage",16,4,"proto.Message.LiveLocationMessage"],[22,"requestPaymentMessage",16,4,"proto.Message.RequestPaymentMessage"],[23,"declinePaymentRequestMessage",16,4,"proto.Message.DeclinePaymentRequestMessage"],[24,"cancelPaymentRequestMessage",16,4,"proto.Message.CancelPaymentRequestMessage"],[25,"templateMessage",16,4,"proto.Message.TemplateMessage"],[26,"stickerMessage",16,4,"proto.Message.StickerMessage"],[28,"groupInviteMessage",16,4,"proto.Message.GroupInviteMessage"],[29,"templateButtonReplyMessage",16,4,"proto.Message.TemplateButtonReplyMessage"],[30,"productMessage",16,4,"proto.Message.ProductMessage"],[31,"deviceSentMessage",16,4,"proto.Message.DeviceSentMessage"],[35,"messageContextInfo",16,4,"proto.MessageContextInfo"],[36,"listMessage",16,4,"proto.Message.ListMessage"],[37,"viewOnceMessage",16,4,"proto.Message.FutureProofMessage"],[38,"orderMessage",16,4,"proto.Message.OrderMessage"],[39,"listResponseMessage",16,4,"proto.Message.ListResponseMessage"],[40,"ephemeralMessage",16,4,"proto.Message.FutureProofMessage"],[41,"invoiceMessage",16,4,"proto.Message.InvoiceMessage"],[42,"buttonsMessage",16,4,"proto.Message.ButtonsMessage"],[43,"buttonsResponseMessage",16,4,"proto.Message.ButtonsResponseMessage"],[44,"paymentInviteMessage",16,4,"proto.Message.PaymentInviteMessage"],[45,"interactiveMessage",16,4,"proto.Message.InteractiveMessage"],[46,"reactionMessage",16,4,"proto.Message.ReactionMessage"],[47,"stickerSyncRmrMessage",16,4,"proto.Message.StickerSyncRMRMessage"],[48,"interactiveResponseMessage",16,4,"proto.Message.InteractiveResponseMessage"],[49,"pollCreationMessage",16,4,"proto.Message.PollCreationMessage"],[50,"pollUpdateMessage",16,4,"proto.Message.PollUpdateMessage"],[51,"keepInChatMessage",16,4,"proto.Message.KeepInChatMessage"],[53,"documentWithCaptionMessage",16,4,"proto.Message.FutureProofMessage"],[54,"requestPhoneNumberMessage",16,4,"proto.Message.RequestPhoneNumberMessage"],[55,"viewOnceMessageV2",16,4,"proto.Message.FutureProofMessage"],[56,"encReactionMessage",16,4,"proto.Message.EncReactionMessage"],[58,"editedMessage",16,4,"proto.Message.FutureProofMessage"],[59,"viewOnceMessageV2Extension",16,4,"proto.Message.FutureProofMessage"],[60,"pollCreationMessageV2",16,4,"proto.Message.PollCreationMessage"],[61,"scheduledCallCreationMessage",16,4,"proto.Message.ScheduledCallCreationMessage"],[62,"groupMentionedMessage",16,4,"proto.Message.FutureProofMessage"],[63,"pinInChatMessage",16,4,"proto.Message.PinInChatMessage"],[64,"pollCreationMessageV3",16,4,"proto.Message.PollCreationMessage"],[65,"scheduledCallEditMessage",16,4,"proto.Message.ScheduledCallEditMessage"],[66,"ptvMessage",16,4,"proto.Message.VideoMessage"],[67,"botInvokeMessage",16,4,"proto.Message.FutureProofMessage"],[69,"callLogMesssage",16,4,"proto.Message.CallLogMessage"],[70,"messageHistoryBundle",16,4,"proto.Message.MessageHistoryBundle"],[71,"encCommentMessage",16,4,"proto.Message.EncCommentMessage"],[72,"bcallMessage",16,4,"proto.Message.BCallMessage"],[74,"lottieStickerMessage",16,4,"proto.Message.FutureProofMessage"],[75,"eventMessage",16,4,"proto.Message.EventMessage"],[76,"encEventResponseMessage",16,4,"proto.Message.EncEventResponseMessage"],[77,"commentMessage",16,4,"proto.Message.CommentMessage"],[78,"newsletterAdminInviteMessage",16,4,"proto.Message.NewsletterAdminInviteMessage"],[80,"placeholderMessage",16,4,"proto.Message.PlaceholderMessage"],[82,"secretEncryptedMessage",16,4,"proto.Message.SecretEncryptedMessage"],[83,"albumMessage",16,4,"proto.Message.AlbumMessage"],[85,"eventCoverImage",16,4,"proto.Message.FutureProofMessage"],[86,"stickerPackMessage",16,4,"proto.Message.StickerPackMessage"],[87,"statusMentionMessage",16,4,"proto.Message.FutureProofMessage"],[88,"pollResultSnapshotMessage",16,4,"proto.Message.PollResultSnapshotMessage"],[90,"pollCreationOptionImageMessage",16,4,"proto.Message.FutureProofMessage"],[91,"associatedChildMessage",16,4,"proto.Message.FutureProofMessage"],[92,"groupStatusMentionMessage",16,4,"proto.Message.FutureProofMessage"],[93,"pollCreationMessageV4",16,4,"proto.Message.FutureProofMessage"],[95,"statusAddYours",16,4,"proto.Message.FutureProofMessage"],[96,"groupStatusMessage",16,4,"proto.Message.FutureProofMessage"],[97,"richResponseMessage",16,4,"proto.AIRichResponseMessage"],[98,"statusNotificationMessage",16,4,"proto.Message.StatusNotificationMessage"],[99,"limitSharingMessage",16,4,"proto.Message.FutureProofMessage"],[100,"botTaskMessage",16,4,"proto.Message.FutureProofMessage"],[101,"questionMessage",16,4,"proto.Message.FutureProofMessage"],[102,"messageHistoryNotice",16,4,"proto.Message.MessageHistoryNotice"],[103,"groupStatusMessageV2",16,4,"proto.Message.FutureProofMessage"],[104,"botForwardedMessage",16,4,"proto.Message.FutureProofMessage"],[105,"statusQuestionAnswerMessage",16,4,"proto.Message.StatusQuestionAnswerMessage"],[106,"questionReplyMessage",16,4,"proto.Message.FutureProofMessage"],[107,"questionResponseMessage",16,4,"proto.Message.QuestionResponseMessage"],[109,"statusQuotedMessage",16,4,"proto.Message.StatusQuotedMessage"],[110,"statusStickerInteractionMessage",16,4,"proto.Message.StatusStickerInteractionMessage"],[111,"pollCreationMessageV5",16,4,"proto.Message.PollCreationMessage"],[113,"newsletterFollowerInviteMessageV2",16,4,"proto.Message.NewsletterFollowerInviteMessage"],[115,"pollResultSnapshotMessageV3",16,4,"proto.Message.PollResultSnapshotMessage"],[116,"newsletterAdminProfileMessage",16,4,"proto.Message.FutureProofMessage"],[118,"spoilerMessage",16,4,"proto.Message.FutureProofMessage"],[119,"pollCreationMessageV6",16,4,"proto.Message.PollCreationMessage"],[120,"conditionalRevealMessage",16,4,"proto.Message.ConditionalRevealMessage"],[121,"pollAddOptionMessage",16,4,"proto.Message.PollAddOptionMessage"],[122,"eventInviteMessage",16,4,"proto.Message.EventInviteMessage"],[123,"groupRootKeyShare",16,4,"proto.GroupRootKeyShare"],[124,"paymentReminderMessage",16,4,"proto.Message.PaymentReminderMessage"],[125,"splitPaymentMessage",16,4,"proto.Message.SplitPaymentMessage"],[126,"newsletterAdminProfileStatusMessage",16,4,"proto.Message.FutureProofMessage"],[127,"rootSecretDistributeMessage",16,4,"proto.Message.RootSecretDistributeMessage"],[128,"splitPaymentUpdateMessage",16,4,"proto.Message.SplitPaymentUpdateMessage"],[129,"musicMessage",16,4,"proto.Message.MusicMessage"],[130,"statusLinkPreviewMetadata",16,4,"proto.Message.StatusLinkPreviewMetadata"],[131,"botPlatformRegistrationSuccessMessage",16,4,"proto.Message.FutureProofMessage"],[132,"newsletterScheduledMessage",16,4,"proto.Message.FutureProofMessage"],[133,"acp2SettingMessage",16,4,"proto.Message.FutureProofMessage"],[134,"audioStickerMessage",16,4,"proto.Message.FutureProofMessage"],[135,"instantImageMessage",16,4,"proto.Message.ImageMessage"],[136,"requestLocationMessage",16,4,"proto.Message.RequestLocationMessage"],[137,"botGroupParticipantMessage",16,4,"proto.Message.FutureProofMessage"],[138,"requestLocationUpdateMessage",16,4,"proto.Message.RequestLocationUpdateMessage"],[139,"vpcRequestMessage",16,4,"proto.Message.VpcRequestMessage"],[140,"instantVideoMessage",16,4,"proto.Message.VideoMessage"],[141,"paymentDetailsMessage",16,4,"proto.Message.PaymentDetailsMessage"],[142,"audioStickerPackMessage",16,4,"proto.Message.FutureProofMessage"],[143,"upiQrImageMessage",16,4,"proto.Message.UpiQrImageMessage"],[144,"forwardedInteractiveA2UiMessage",16,4,"proto.Message.FutureProofMessage"]],0,C=>{$lazy(C,"AlbumMessage",()=>$M("proto.Message.AlbumMessage",[[2,"expectedImageCount",3,4],[3,"expectedVideoCount",3,4],[17,"contextInfo",16,4,"proto.ContextInfo"]],0,0));$lazy(C,"AppStateFatalExceptionNotification",()=>$M("proto.Message.AppStateFatalExceptionNotification",[[1,"collectionNames",13,1],[2,"timestamp",5,4]],0,0));$lazy(C,"AppStateSyncKey",()=>$M("proto.Message.AppStateSyncKey",[[1,"keyId",16,4,"proto.Message.AppStateSyncKeyId"],[2,"keyData",16,4,"proto.Message.AppStateSyncKeyData"]],0,0));$lazy(C,"AppStateSyncKeyData",()=>$M("proto.Message.AppStateSyncKeyData",[[1,"keyData",14,4],[2,"fingerprint",16,4,"proto.Message.AppStateSyncKeyFingerprint"],[3,"timestamp",5,4]],0,0));$lazy(C,"AppStateSyncKeyFingerprint",()=>$M("proto.Message.AppStateSyncKeyFingerprint",[[1,"rawId",3,4],[2,"currentIndex",3,4],[3,"deviceIndexes",3,3]],0,0));$lazy(C,"AppStateSyncKeyId",()=>$M("proto.Message.AppStateSyncKeyId",[[1,"keyId",14,4]],0,0));$lazy(C,"AppStateSyncKeyRequest",()=>$M("proto.Message.AppStateSyncKeyRequest",[[1,"keyIds",16,1,"proto.Message.AppStateSyncKeyId"]],0,0));$lazy(C,"AppStateSyncKeyShare",()=>$M("proto.Message.AppStateSyncKeyShare",[[1,"keys",16,1,"proto.Message.AppStateSyncKey"]],0,0));$lazy(C,"AudioMessage",()=>$M("proto.Message.AudioMessage",[[1,"url",13,4],[2,"mimetype",13,4],[3,"fileSha256",14,4],[4,"fileLength",6,4],[5,"seconds",3,4],[6,"ptt",12,4],[7,"mediaKey",14,4],[8,"fileEncSha256",14,4],[9,"directPath",13,4],[10,"mediaKeyTimestamp",5,4],[17,"contextInfo",16,4,"proto.ContextInfo"],[18,"streamingSidecar",14,4],[19,"waveform",14,4],[20,"backgroundArgb",8,4],[21,"viewOnce",12,4],[22,"accessibilityLabel",13,4],[24,"caption",13,4]],0,0));$lazy(C,"BCallMessage",()=>$M("proto.Message.BCallMessage",[[1,"sessionId",13,4],[2,"mediaType",15,4,"proto.Message.BCallMessage.MediaType"],[3,"masterKey",14,4],[4,"caption",13,4]],0,C=>{$lazy(C,"MediaType",()=>$E(["UNKNOWN",0,"AUDIO",1,"VIDEO",2]));}));$lazy(C,"BotHistoryShareSyncMetadata",()=>$M("proto.Message.BotHistoryShareSyncMetadata",[[1,"botJid",13,4],[2,"historyShareCutoffTimestamp",5,4],[3,"historyShareMessages",16,1,"proto.Message.HistoryShareMessageEntry"]],0,0));$lazy(C,"ButtonsMessage",()=>$M("proto.Message.ButtonsMessage",[[1,"text",13,0],[2,"documentMessage",16,0,"proto.Message.DocumentMessage"],[3,"imageMessage",16,0,"proto.Message.ImageMessage"],[4,"videoMessage",16,0,"proto.Message.VideoMessage"],[5,"locationMessage",16,0,"proto.Message.LocationMessage"],[6,"contentText",13,4],[7,"footerText",13,4],[8,"contextInfo",16,4,"proto.ContextInfo"],[9,"buttons",16,1,"proto.Message.ButtonsMessage.Button"],[10,"headerType",15,4,"proto.Message.ButtonsMessage.HeaderType"]],["header",["text","documentMessage","imageMessage","videoMessage","locationMessage"]],C=>{$lazy(C,"Button",()=>$M("proto.Message.ButtonsMessage.Button",[[1,"buttonId",13,4],[2,"buttonText",16,4,"proto.Message.ButtonsMessage.Button.ButtonText"],[3,"type",15,4,"proto.Message.ButtonsMessage.Button.Type"],[4,"nativeFlowInfo",16,4,"proto.Message.ButtonsMessage.Button.NativeFlowInfo"]],0,C=>{$lazy(C,"ButtonText",()=>$M("proto.Message.ButtonsMessage.Button.ButtonText",[[1,"displayText",13,4]],0,0));$lazy(C,"NativeFlowInfo",()=>$M("proto.Message.ButtonsMessage.Button.NativeFlowInfo",[[1,"name",13,4],[2,"paramsJson",13,4]],0,0));$lazy(C,"Type",()=>$E(["UNKNOWN",0,"RESPONSE",1,"NATIVE_FLOW",2]));}));$lazy(C,"HeaderType",()=>$E(["UNKNOWN",0,"EMPTY",1,"TEXT",2,"DOCUMENT",3,"IMAGE",4,"VIDEO",5,"LOCATION",6]));}));$lazy(C,"ButtonsResponseMessage",()=>$M("proto.Message.ButtonsResponseMessage",[[1,"selectedButtonId",13,4],[2,"selectedDisplayText",13,0],[3,"contextInfo",16,4,"proto.ContextInfo"],[4,"type",15,4,"proto.Message.ButtonsResponseMessage.Type"]],["response",["selectedDisplayText"]],C=>{$lazy(C,"Type",()=>$E(["UNKNOWN",0,"DISPLAY_TEXT",1]));}));$lazy(C,"Call",()=>$M("proto.Message.Call",[[1,"callKey",14,4],[2,"conversionSource",13,4],[3,"conversionData",14,4],[4,"conversionDelaySeconds",3,4],[5,"ctwaSignals",13,4],[6,"ctwaPayload",14,4],[7,"contextInfo",16,4,"proto.ContextInfo"],[8,"nativeFlowCallButtonPayload",13,4],[9,"deeplinkPayload",13,4],[10,"messageContextInfo",16,4,"proto.MessageContextInfo"],[11,"callEntryPoint",3,4],[12,"callReason",13,4],[13,"reasonForCalling",16,4,"proto.Message.Call.ReasonForCalling"],[14,"serviceCallContext",16,4,"proto.Message.Call.ServiceCallContext"]],0,C=>{$lazy(C,"ReasonForCalling",()=>$M("proto.Message.Call.ReasonForCalling",[[1,"callId",13,4],[2,"revision",3,4],[3,"reason",13,4]],0,0));$lazy(C,"ServiceCallContext",()=>$M("proto.Message.Call.ServiceCallContext",[[1,"version",3,4],[2,"businessLid",13,4],[3,"callerDeviceJid",13,4],[4,"nativeCallId",13,4]],0,0));}));$lazy(C,"CallLogMessage",()=>$M("proto.Message.CallLogMessage",[[1,"isVideo",12,4],[2,"callOutcome",15,4,"proto.Message.CallLogMessage.CallOutcome"],[3,"durationSecs",5,4],[4,"callType",15,4,"proto.Message.CallLogMessage.CallType"],[5,"participants",16,1,"proto.Message.CallLogMessage.CallParticipant"]],0,C=>{$lazy(C,"CallOutcome",()=>$E(["CONNECTED",0,"MISSED",1,"FAILED",2,"REJECTED",3,"ACCEPTED_ELSEWHERE",4,"ONGOING",5,"SILENCED_BY_DND",6,"SILENCED_UNKNOWN_CALLER",7]));$lazy(C,"CallParticipant",()=>$M("proto.Message.CallLogMessage.CallParticipant",[[1,"jid",13,4],[2,"callOutcome",15,4,"proto.Message.CallLogMessage.CallOutcome"]],0,0));$lazy(C,"CallType",()=>$E(["REGULAR",0,"SCHEDULED_CALL",1,"VOICE_CHAT",2]));}));$lazy(C,"CancelPaymentRequestMessage",()=>$M("proto.Message.CancelPaymentRequestMessage",[[1,"key",16,4,"proto.MessageKey"]],0,0));$lazy(C,"Chat",()=>$M("proto.Message.Chat",[[1,"displayName",13,4],[2,"id",13,4]],0,0));$lazy(C,"ChatAnimatedWallpaper",()=>$M("proto.Message.ChatAnimatedWallpaper",[[1,"animatedWallpaperId",13,4],[2,"dimLevel",1,4]],0,0));$lazy(C,"ChatCustomImageWallpaper",()=>$M("proto.Message.ChatCustomImageWallpaper",[[1,"directPath",13,4],[2,"mediaKey",14,4],[3,"fileEncSha256",14,4],[4,"fileSha256",14,4],[5,"dimLevel",1,4]],0,0));$lazy(C,"ChatDefaultWallpaper",()=>$M("proto.Message.ChatDefaultWallpaper",[[1,"isDoodleEnabled",12,4]],0,0));$lazy(C,"ChatModeFutureProof",()=>$M("proto.Message.ChatModeFutureProof",[[1,"chatMode",15,4,"proto.Message.ChatModeFutureProof.ChatMode"],[20,"internalPilot",16,0,"proto.Message.ChatModeFutureProof.InternalPilotTrigger"]],["trigger",["internalPilot"]],C=>{$lazy(C,"ChatMode",()=>$E(["NOTIFIED",0,"READ_ONLY",1,"BLOCKED",2]));$lazy(C,"InternalPilotTrigger",()=>$M("proto.Message.ChatModeFutureProof.InternalPilotTrigger",[],0,0));}));$lazy(C,"ChatSolidColorWallpaper",()=>$M("proto.Message.ChatSolidColorWallpaper",[[1,"backgroundLightArgb",8,4],[2,"backgroundDarkArgb",8,4],[3,"isDoodleEnabled",12,4],[4,"doodleLightArgb",8,4],[5,"doodleDarkArgb",8,4]],0,0));$lazy(C,"ChatStockImageWallpaper",()=>$M("proto.Message.ChatStockImageWallpaper",[[1,"stockImageId",13,4],[2,"dimLevel",1,4]],0,0));$lazy(C,"ChatThemeSetting",()=>$M("proto.Message.ChatThemeSetting",[[1,"settingTimestampMs",5,4],[2,"clearTheme",12,4],[3,"colorSchemeId",13,4],[10,"defaultWallpaper",16,0,"proto.Message.ChatDefaultWallpaper"],[11,"solidColor",16,0,"proto.Message.ChatSolidColorWallpaper"],[12,"stockImage",16,0,"proto.Message.ChatStockImageWallpaper"],[13,"customImage",16,0,"proto.Message.ChatCustomImageWallpaper"],[14,"animatedWallpaper",16,0,"proto.Message.ChatAnimatedWallpaper"]],["wallpaper",["defaultWallpaper","solidColor","stockImage","customImage","animatedWallpaper"]],0));$lazy(C,"CloudAPIThreadControlNotification",()=>$M("proto.Message.CloudAPIThreadControlNotification",[[1,"status",15,4,"proto.Message.CloudAPIThreadControlNotification.CloudAPIThreadControl"],[2,"senderNotificationTimestampMs",5,4],[3,"consumerLid",13,4],[4,"consumerPhoneNumber",13,4],[5,"notificationContent",16,4,"proto.Message.CloudAPIThreadControlNotification.CloudAPIThreadControlNotificationContent"],[6,"shouldSuppressNotification",12,4]],0,C=>{$lazy(C,"CloudAPIThreadControl",()=>$E(["UNKNOWN",0,"CONTROL_PASSED",1,"CONTROL_TAKEN",2,"INFO",3]));$lazy(C,"CloudAPIThreadControlNotificationContent",()=>$M("proto.Message.CloudAPIThreadControlNotification.CloudAPIThreadControlNotificationContent",[[1,"handoffNotificationText",13,4],[2,"extraJson",13,4]],0,0));}));$lazy(C,"CoexConnectionDescriptor",()=>$M("proto.Message.CoexConnectionDescriptor",[[1,"providerId",5,4],[2,"product",13,4]],0,0));$lazy(C,"CommentMessage",()=>$M("proto.Message.CommentMessage",[[1,"message",16,4,"proto.Message"],[2,"targetMessageKey",16,4,"proto.MessageKey"]],0,0));$lazy(C,"CompanionRecoveryKeyDistribution",()=>$M("proto.Message.CompanionRecoveryKeyDistribution",[[1,"primaryRecoveryPubKey",14,4],[2,"recoveryKeyDistributionTimestamp",5,4],[3,"primaryRecoveryKemPubKey",14,4]],0,0));$lazy(C,"ConditionalRevealMessage",()=>$M("proto.Message.ConditionalRevealMessage",[[1,"encPayload",14,4],[2,"encIv",14,4],[3,"conditionalRevealMessageType",15,4,"proto.Message.ConditionalRevealMessage.ConditionalRevealMessageType"],[4,"revealKeyId",13,4]],0,C=>{$lazy(C,"ConditionalRevealMessageType",()=>$E(["UNKNOWN",0,"SCHEDULED_MESSAGE",1]));}));$lazy(C,"ContactMessage",()=>$M("proto.Message.ContactMessage",[[1,"displayName",13,4],[16,"vcard",13,4],[17,"contextInfo",16,4,"proto.ContextInfo"],[18,"isSelfContact",12,4]],0,0));$lazy(C,"ContactsArrayMessage",()=>$M("proto.Message.ContactsArrayMessage",[[1,"displayName",13,4],[2,"contacts",16,1,"proto.Message.ContactMessage"],[17,"contextInfo",16,4,"proto.ContextInfo"]],0,0));$lazy(C,"DeclinePaymentRequestMessage",()=>$M("proto.Message.DeclinePaymentRequestMessage",[[1,"key",16,4,"proto.MessageKey"]],0,0));$lazy(C,"DeviceSentMessage",()=>$M("proto.Message.DeviceSentMessage",[[1,"destinationJid",13,4],[2,"message",16,4,"proto.Message"],[3,"phash",13,4]],0,0));$lazy(C,"DocumentMessage",()=>$M("proto.Message.DocumentMessage",[[1,"url",13,4],[2,"mimetype",13,4],[3,"title",13,4],[4,"fileSha256",14,4],[5,"fileLength",6,4],[6,"pageCount",3,4],[7,"mediaKey",14,4],[8,"fileName",13,4],[9,"fileEncSha256",14,4],[10,"directPath",13,4],[11,"mediaKeyTimestamp",5,4],[12,"contactVcard",12,4],[13,"thumbnailDirectPath",13,4],[14,"thumbnailSha256",14,4],[15,"thumbnailEncSha256",14,4],[16,"jpegThumbnail",14,4],[17,"contextInfo",16,4,"proto.ContextInfo"],[18,"thumbnailHeight",3,4],[19,"thumbnailWidth",3,4],[20,"caption",13,4],[21,"accessibilityLabel",13,4],[23,"qrUrl",13,4]],0,0));$lazy(C,"EncCommentMessage",()=>$M("proto.Message.EncCommentMessage",[[1,"targetMessageKey",16,4,"proto.MessageKey"],[2,"encPayload",14,4],[3,"encIv",14,4]],0,0));$lazy(C,"EncEventResponseMessage",()=>$M("proto.Message.EncEventResponseMessage",[[1,"eventCreationMessageKey",16,4,"proto.MessageKey"],[2,"encPayload",14,4],[3,"encIv",14,4]],0,0));$lazy(C,"EncReactionMessage",()=>$M("proto.Message.EncReactionMessage",[[1,"targetMessageKey",16,4,"proto.MessageKey"],[2,"encPayload",14,4],[3,"encIv",14,4]],0,0));$lazy(C,"EventInviteMessage",()=>$M("proto.Message.EventInviteMessage",[[1,"contextInfo",16,4,"proto.ContextInfo"],[2,"eventId",13,4],[3,"eventTitle",13,4],[4,"jpegThumbnail",14,4],[5,"startTime",5,4],[6,"caption",13,4],[7,"isCanceled",12,4],[8,"endTime",5,4],[9,"callLink",13,4],[10,"coverImageHandle",13,4],[11,"locationName",13,4],[12,"lastUpdatedTsUsec",5,4],[13,"status",15,4,"proto.Message.EventInviteMessage.EventStatus"],[14,"coverImageOrigin",15,4,"proto.Message.EventInviteMessage.CoverImageOrigin"]],0,C=>{$lazy(C,"CoverImageOrigin",()=>$E(["COVER_IMAGE_ORIGIN_UNKNOWN",0,"COVER_IMAGE_ORIGIN_USER_IMAGE",1,"COVER_IMAGE_ORIGIN_AI_GENERATED",2,"COVER_IMAGE_ORIGIN_PRESET_LIBRARY",3]));$lazy(C,"EventStatus",()=>$E(["UNKNOWN",0,"ACTIVE",1,"CANCELED",2,"SUSPENDED",3,"DELETED",4,"LEFT_EVENT",5,"REMOVED_FROM_INVITE_LIST",6]));}));$lazy(C,"EventMessage",()=>$M("proto.Message.EventMessage",[[1,"contextInfo",16,4,"proto.ContextInfo"],[2,"isCanceled",12,4],[3,"name",13,4],[4,"description",13,4],[5,"location",16,4,"proto.Message.LocationMessage"],[6,"joinLink",13,4],[7,"startTime",5,4],[8,"endTime",5,4],[9,"extraGuestsAllowed",12,4],[10,"isScheduleCall",12,4],[11,"hasReminder",12,4],[12,"reminderOffsetSec",5,4]],0,0));$lazy(C,"EventResponseMessage",()=>$M("proto.Message.EventResponseMessage",[[1,"response",15,4,"proto.Message.EventResponseMessage.EventResponseType"],[2,"timestampMs",5,4],[3,"extraGuestCount",2,4]],0,C=>{$lazy(C,"EventResponseType",()=>$E(["UNKNOWN",0,"GOING",1,"NOT_GOING",2,"MAYBE",3]));}));$lazy(C,"ExtendedTextMessage",()=>$M("proto.Message.ExtendedTextMessage",[[1,"text",13,4],[2,"matchedText",13,4],[5,"description",13,4],[6,"title",13,4],[7,"textArgb",8,4],[8,"backgroundArgb",8,4],[9,"font",15,4,"proto.Message.ExtendedTextMessage.FontType"],[10,"previewType",15,4,"proto.Message.ExtendedTextMessage.PreviewType"],[16,"jpegThumbnail",14,4],[17,"contextInfo",16,4,"proto.ContextInfo"],[18,"doNotPlayInline",12,4],[19,"thumbnailDirectPath",13,4],[20,"thumbnailSha256",14,4],[21,"thumbnailEncSha256",14,4],[22,"mediaKey",14,4],[23,"mediaKeyTimestamp",5,4],[24,"thumbnailHeight",3,4],[25,"thumbnailWidth",3,4],[26,"inviteLinkGroupType",15,4,"proto.Message.ExtendedTextMessage.InviteLinkGroupType"],[27,"inviteLinkParentGroupSubjectV2",13,4],[28,"inviteLinkParentGroupThumbnailV2",14,4],[29,"inviteLinkGroupTypeV2",15,4,"proto.Message.ExtendedTextMessage.InviteLinkGroupType"],[30,"viewOnce",12,4],[31,"videoHeight",3,4],[32,"videoWidth",3,4],[33,"faviconMmsMetadata",16,4,"proto.Message.MMSThumbnailMetadata"],[34,"linkPreviewMetadata",16,4,"proto.Message.LinkPreviewMetadata"],[35,"paymentLinkMetadata",16,4,"proto.Message.PaymentLinkMetadata"],[36,"endCardTiles",16,1,"proto.Message.VideoEndCard"],[37,"videoContentUrl",13,4],[38,"musicMetadata",16,4,"proto.EmbeddedMusic"],[39,"paymentExtendedMetadata",16,4,"proto.Message.PaymentExtendedMetadata"]],0,C=>{$lazy(C,"FontType",()=>$E(["SYSTEM",0,"SYSTEM_TEXT",1,"FB_SCRIPT",2,"SYSTEM_BOLD",6,"MORNINGBREEZE_REGULAR",7,"CALISTOGA_REGULAR",8,"EXO2_EXTRABOLD",9,"COURIERPRIME_BOLD",10]));$lazy(C,"InviteLinkGroupType",()=>$E(["DEFAULT",0,"PARENT",1,"SUB",2,"DEFAULT_SUB",3]));$lazy(C,"PreviewType",()=>$E(["NONE",0,"VIDEO",1,"PLACEHOLDER",4,"IMAGE",5,"PAYMENT_LINKS",6,"PROFILE",7]));}));$lazy(C,"FullHistorySyncOnDemandConfig",()=>$M("proto.Message.FullHistorySyncOnDemandConfig",[[1,"historyFromTimestamp",6,4],[2,"historyDurationDays",3,4]],0,0));$lazy(C,"FullHistorySyncOnDemandRequestMetadata",()=>$M("proto.Message.FullHistorySyncOnDemandRequestMetadata",[[1,"requestId",13,4],[2,"businessProduct",13,4],[3,"opaqueClientData",14,4],[4,"connection",16,4,"proto.Message.CoexConnectionDescriptor"]],0,0));$lazy(C,"FutureProofMessage",()=>$M("proto.Message.FutureProofMessage",[[1,"message",16,4,"proto.Message"]],0,0));$lazy(C,"GroupInviteMessage",()=>$M("proto.Message.GroupInviteMessage",[[1,"groupJid",13,4],[2,"inviteCode",13,4],[3,"inviteExpiration",5,4],[4,"groupName",13,4],[5,"jpegThumbnail",14,4],[6,"caption",13,4],[7,"contextInfo",16,4,"proto.ContextInfo"],[8,"groupType",15,4,"proto.Message.GroupInviteMessage.GroupType"]],0,C=>{$lazy(C,"GroupType",()=>$E(["DEFAULT",0,"PARENT",1]));}));$lazy(C,"HighlyStructuredMessage",()=>$M("proto.Message.HighlyStructuredMessage",[[1,"namespace",13,4],[2,"elementName",13,4],[3,"params",13,1],[4,"fallbackLg",13,4],[5,"fallbackLc",13,4],[6,"localizableParams",16,1,"proto.Message.HighlyStructuredMessage.HSMLocalizableParameter"],[7,"deterministicLg",13,4],[8,"deterministicLc",13,4],[9,"hydratedHsm",16,4,"proto.Message.TemplateMessage"]],0,C=>{$lazy(C,"HSMLocalizableParameter",()=>$M("proto.Message.HighlyStructuredMessage.HSMLocalizableParameter",[[1,"default",13,4],[2,"currency",16,0,"proto.Message.HighlyStructuredMessage.HSMLocalizableParameter.HSMCurrency"],[3,"dateTime",16,0,"proto.Message.HighlyStructuredMessage.HSMLocalizableParameter.HSMDateTime"]],["paramOneof",["currency","dateTime"]],C=>{$lazy(C,"HSMCurrency",()=>$M("proto.Message.HighlyStructuredMessage.HSMLocalizableParameter.HSMCurrency",[[1,"currencyCode",13,4],[2,"amount1000",5,4]],0,0));$lazy(C,"HSMDateTime",()=>$M("proto.Message.HighlyStructuredMessage.HSMLocalizableParameter.HSMDateTime",[[1,"component",16,0,"proto.Message.HighlyStructuredMessage.HSMLocalizableParameter.HSMDateTime.HSMDateTimeComponent"],[2,"unixEpoch",16,0,"proto.Message.HighlyStructuredMessage.HSMLocalizableParameter.HSMDateTime.HSMDateTimeUnixEpoch"]],["datetimeOneof",["component","unixEpoch"]],C=>{$lazy(C,"HSMDateTimeComponent",()=>$M("proto.Message.HighlyStructuredMessage.HSMLocalizableParameter.HSMDateTime.HSMDateTimeComponent",[[1,"dayOfWeek",15,4,"proto.Message.HighlyStructuredMessage.HSMLocalizableParameter.HSMDateTime.HSMDateTimeComponent.DayOfWeekType"],[2,"year",3,4],[3,"month",3,4],[4,"dayOfMonth",3,4],[5,"hour",3,4],[6,"minute",3,4],[7,"calendar",15,4,"proto.Message.HighlyStructuredMessage.HSMLocalizableParameter.HSMDateTime.HSMDateTimeComponent.CalendarType"]],0,C=>{$lazy(C,"CalendarType",()=>$E(["GREGORIAN",1,"SOLAR_HIJRI",2]));$lazy(C,"DayOfWeekType",()=>$E(["MONDAY",1,"TUESDAY",2,"WEDNESDAY",3,"THURSDAY",4,"FRIDAY",5,"SATURDAY",6,"SUNDAY",7]));}));$lazy(C,"HSMDateTimeUnixEpoch",()=>$M("proto.Message.HighlyStructuredMessage.HSMLocalizableParameter.HSMDateTime.HSMDateTimeUnixEpoch",[[1,"timestamp",5,4]],0,0));}));}));}));$lazy(C,"HistoryShareMessageEntry",()=>$M("proto.Message.HistoryShareMessageEntry",[[1,"stanzaId",13,4],[2,"messageSecretProof",14,4]],0,0));$lazy(C,"HistorySyncMessageAccessStatus",()=>$M("proto.Message.HistorySyncMessageAccessStatus",[[1,"completeAccessGranted",12,4]],0,0));$lazy(C,"HistorySyncNotification",()=>$M("proto.Message.HistorySyncNotification",[[1,"fileSha256",14,4],[2,"fileLength",6,4],[3,"mediaKey",14,4],[4,"fileEncSha256",14,4],[5,"directPath",13,4],[6,"syncType",15,4,"proto.Message.HistorySyncType"],[7,"chunkOrder",3,4],[8,"originalMessageId",13,4],[9,"progress",3,4],[10,"oldestMsgInChunkTimestampSec",5,4],[11,"initialHistBootstrapInlinePayload",14,4],[12,"peerDataRequestSessionId",13,4],[13,"fullHistorySyncOnDemandRequestMetadata",16,4,"proto.Message.FullHistorySyncOnDemandRequestMetadata"],[14,"encHandle",13,4],[15,"messageAccessStatus",16,4,"proto.Message.HistorySyncMessageAccessStatus"]],0,0));$lazy(C,"HistorySyncType",()=>$E(["INITIAL_BOOTSTRAP",0,"INITIAL_STATUS_V3",1,"FULL",2,"RECENT",3,"PUSH_NAME",4,"NON_BLOCKING_DATA",5,"ON_DEMAND",6,"NO_HISTORY",7,"MESSAGE_ACCESS_STATUS",8,"RECENT_CONVERSATIONS_ON_DEMAND",9]));$lazy(C,"ImageMessage",()=>$M("proto.Message.ImageMessage",[[1,"url",13,4],[2,"mimetype",13,4],[3,"caption",13,4],[4,"fileSha256",14,4],[5,"fileLength",6,4],[6,"height",3,4],[7,"width",3,4],[8,"mediaKey",14,4],[9,"fileEncSha256",14,4],[10,"interactiveAnnotations",16,1,"proto.InteractiveAnnotation"],[11,"directPath",13,4],[12,"mediaKeyTimestamp",5,4],[16,"jpegThumbnail",14,4],[17,"contextInfo",16,4,"proto.ContextInfo"],[18,"firstScanSidecar",14,4],[19,"firstScanLength",3,4],[20,"experimentGroupId",3,4],[21,"scansSidecar",14,4],[22,"scanLengths",3,3],[23,"midQualityFileSha256",14,4],[24,"midQualityFileEncSha256",14,4],[25,"viewOnce",12,4],[26,"thumbnailDirectPath",13,4],[27,"thumbnailSha256",14,4],[28,"thumbnailEncSha256",14,4],[29,"staticUrl",13,4],[30,"annotations",16,1,"proto.InteractiveAnnotation"],[31,"imageSourceType",15,4,"proto.Message.ImageMessage.ImageSourceType"],[32,"accessibilityLabel",13,4],[34,"qrUrl",13,4]],0,C=>{$lazy(C,"ImageSourceType",()=>$E(["USER_IMAGE",0,"AI_GENERATED",1,"AI_MODIFIED",2,"RASTERIZED_TEXT_STATUS",3]));}));$lazy(C,"InitialSecurityNotificationSettingSync",()=>$M("proto.Message.InitialSecurityNotificationSettingSync",[[1,"securityNotificationEnabled",12,4],[2,"initialAppTheme",2,4]],0,0));$lazy(C,"InsightDeliveryState",()=>$E(["SENT",0,"DELIVERED",1,"READ",2,"REPLIED",3,"QUICK_REPLIED",4]));$lazy(C,"InteractiveMessage",()=>$M("proto.Message.InteractiveMessage",[[1,"header",16,4,"proto.Message.InteractiveMessage.Header"],[2,"body",16,4,"proto.Message.InteractiveMessage.Body"],[3,"footer",16,4,"proto.Message.InteractiveMessage.Footer"],[4,"shopStorefrontMessage",16,0,"proto.Message.InteractiveMessage.ShopMessage"],[5,"collectionMessage",16,0,"proto.Message.InteractiveMessage.CollectionMessage"],[6,"nativeFlowMessage",16,0,"proto.Message.InteractiveMessage.NativeFlowMessage"],[7,"carouselMessage",16,0,"proto.Message.InteractiveMessage.CarouselMessage"],[8,"bloksWidget",16,4,"proto.Message.InteractiveMessage.BloksWidget"],[15,"contextInfo",16,4,"proto.ContextInfo"],[16,"urlTrackingMap",16,4,"proto.UrlTrackingMap"]],["interactiveMessage",["shopStorefrontMessage","collectionMessage","nativeFlowMessage","carouselMessage"]],C=>{$lazy(C,"BloksWidget",()=>$M("proto.Message.InteractiveMessage.BloksWidget",[[1,"uuid",13,4],[2,"data",13,4],[3,"type",13,4],[4,"fallback",13,4]],0,0));$lazy(C,"Body",()=>$M("proto.Message.InteractiveMessage.Body",[[1,"text",13,4]],0,0));$lazy(C,"CarouselMessage",()=>$M("proto.Message.InteractiveMessage.CarouselMessage",[[1,"cards",16,1,"proto.Message.InteractiveMessage"],[2,"messageVersion",2,4],[3,"carouselCardType",15,4,"proto.Message.InteractiveMessage.CarouselMessage.CarouselCardType"]],0,C=>{$lazy(C,"CarouselCardType",()=>$E(["UNKNOWN",0,"HSCROLL_CARDS",1,"ALBUM_IMAGE",2]));}));$lazy(C,"CollectionMessage",()=>$M("proto.Message.InteractiveMessage.CollectionMessage",[[1,"bizJid",13,4],[2,"id",13,4],[3,"messageVersion",2,4]],0,0));$lazy(C,"Footer",()=>$M("proto.Message.InteractiveMessage.Footer",[[1,"text",13,4],[2,"audioMessage",16,0,"proto.Message.AudioMessage"],[3,"hasMediaAttachment",12,4]],["media",["audioMessage"]],0));$lazy(C,"Header",()=>$M("proto.Message.InteractiveMessage.Header",[[1,"title",13,4],[2,"subtitle",13,4],[3,"documentMessage",16,0,"proto.Message.DocumentMessage"],[4,"imageMessage",16,0,"proto.Message.ImageMessage"],[5,"hasMediaAttachment",12,4],[6,"jpegThumbnail",14,0],[7,"videoMessage",16,0,"proto.Message.VideoMessage"],[8,"locationMessage",16,0,"proto.Message.LocationMessage"],[9,"productMessage",16,0,"proto.Message.ProductMessage"],[10,"bloksWidget",16,4,"proto.Message.InteractiveMessage.BloksWidget"]],["media",["documentMessage","imageMessage","jpegThumbnail","videoMessage","locationMessage","productMessage"]],0));$lazy(C,"NativeFlowMessage",()=>$M("proto.Message.InteractiveMessage.NativeFlowMessage",[[1,"buttons",16,1,"proto.Message.InteractiveMessage.NativeFlowMessage.NativeFlowButton"],[2,"messageParamsJson",13,4],[3,"messageVersion",2,4]],0,C=>{$lazy(C,"NativeFlowButton",()=>$M("proto.Message.InteractiveMessage.NativeFlowMessage.NativeFlowButton",[[1,"name",13,4],[2,"buttonParamsJson",13,4]],0,0));}));$lazy(C,"ShopMessage",()=>$M("proto.Message.InteractiveMessage.ShopMessage",[[1,"id",13,4],[2,"surface",15,4,"proto.Message.InteractiveMessage.ShopMessage.Surface"],[3,"messageVersion",2,4]],0,C=>{$lazy(C,"Surface",()=>$E(["UNKNOWN_SURFACE",0,"FB",1,"IG",2,"WA",3]));}));}));$lazy(C,"InteractiveResponseMessage",()=>$M("proto.Message.InteractiveResponseMessage",[[1,"body",16,4,"proto.Message.InteractiveResponseMessage.Body"],[2,"nativeFlowResponseMessage",16,0,"proto.Message.InteractiveResponseMessage.NativeFlowResponseMessage"],[15,"contextInfo",16,4,"proto.ContextInfo"]],["interactiveResponseMessage",["nativeFlowResponseMessage"]],C=>{$lazy(C,"Body",()=>$M("proto.Message.InteractiveResponseMessage.Body",[[1,"text",13,4],[2,"format",15,4,"proto.Message.InteractiveResponseMessage.Body.Format"]],0,C=>{$lazy(C,"Format",()=>$E(["DEFAULT",0,"EXTENSIONS_1",1]));}));$lazy(C,"NativeFlowResponseMessage",()=>$M("proto.Message.InteractiveResponseMessage.NativeFlowResponseMessage",[[1,"name",13,4],[2,"paramsJson",13,4],[3,"version",2,4]],0,0));}));$lazy(C,"InvoiceMessage",()=>$M("proto.Message.InvoiceMessage",[[1,"note",13,4],[2,"token",13,4],[3,"attachmentType",15,4,"proto.Message.InvoiceMessage.AttachmentType"],[4,"attachmentMimetype",13,4],[5,"attachmentMediaKey",14,4],[6,"attachmentMediaKeyTimestamp",5,4],[7,"attachmentFileSha256",14,4],[8,"attachmentFileEncSha256",14,4],[9,"attachmentDirectPath",13,4],[10,"attachmentJpegThumbnail",14,4]],0,C=>{$lazy(C,"AttachmentType",()=>$E(["IMAGE",0,"PDF",1]));}));$lazy(C,"KeepInChatMessage",()=>$M("proto.Message.KeepInChatMessage",[[1,"key",16,4,"proto.MessageKey"],[2,"keepType",15,4,"proto.KeepType"],[3,"timestampMs",5,4]],0,0));$lazy(C,"LinkPreviewMetadata",()=>$M("proto.Message.LinkPreviewMetadata",[[1,"paymentLinkMetadata",16,4,"proto.Message.PaymentLinkMetadata"],[2,"urlMetadata",16,4,"proto.Message.URLMetadata"],[3,"fbExperimentId",3,4],[4,"linkMediaDuration",3,4],[5,"socialMediaPostType",15,4,"proto.Message.LinkPreviewMetadata.SocialMediaPostType"],[6,"linkInlineVideoMuted",12,4],[7,"videoContentUrl",13,4],[8,"musicMetadata",16,4,"proto.EmbeddedMusic"],[9,"videoContentCaption",13,4],[10,"videoId",13,4]],0,C=>{$lazy(C,"SocialMediaPostType",()=>$E(["NONE",0,"REEL",1,"LIVE_VIDEO",2,"LONG_VIDEO",3,"SINGLE_IMAGE",4,"CAROUSEL",5]));}));$lazy(C,"ListMessage",()=>$M("proto.Message.ListMessage",[[1,"title",13,4],[2,"description",13,4],[3,"buttonText",13,4],[4,"listType",15,4,"proto.Message.ListMessage.ListType"],[5,"sections",16,1,"proto.Message.ListMessage.Section"],[6,"productListInfo",16,4,"proto.Message.ListMessage.ProductListInfo"],[7,"footerText",13,4],[8,"contextInfo",16,4,"proto.ContextInfo"]],0,C=>{$lazy(C,"ListType",()=>$E(["UNKNOWN",0,"SINGLE_SELECT",1,"PRODUCT_LIST",2]));$lazy(C,"Product",()=>$M("proto.Message.ListMessage.Product",[[1,"productId",13,4]],0,0));$lazy(C,"ProductListHeaderImage",()=>$M("proto.Message.ListMessage.ProductListHeaderImage",[[1,"productId",13,4],[2,"jpegThumbnail",14,4]],0,0));$lazy(C,"ProductListInfo",()=>$M("proto.Message.ListMessage.ProductListInfo",[[1,"productSections",16,1,"proto.Message.ListMessage.ProductSection"],[2,"headerImage",16,4,"proto.Message.ListMessage.ProductListHeaderImage"],[3,"businessOwnerJid",13,4]],0,0));$lazy(C,"ProductSection",()=>$M("proto.Message.ListMessage.ProductSection",[[1,"title",13,4],[2,"products",16,1,"proto.Message.ListMessage.Product"]],0,0));$lazy(C,"Row",()=>$M("proto.Message.ListMessage.Row",[[1,"title",13,4],[2,"description",13,4],[3,"rowId",13,4]],0,0));$lazy(C,"Section",()=>$M("proto.Message.ListMessage.Section",[[1,"title",13,4],[2,"rows",16,1,"proto.Message.ListMessage.Row"]],0,0));}));$lazy(C,"ListResponseMessage",()=>$M("proto.Message.ListResponseMessage",[[1,"title",13,4],[2,"listType",15,4,"proto.Message.ListResponseMessage.ListType"],[3,"singleSelectReply",16,4,"proto.Message.ListResponseMessage.SingleSelectReply"],[4,"contextInfo",16,4,"proto.ContextInfo"],[5,"description",13,4]],0,C=>{$lazy(C,"ListType",()=>$E(["UNKNOWN",0,"SINGLE_SELECT",1]));$lazy(C,"SingleSelectReply",()=>$M("proto.Message.ListResponseMessage.SingleSelectReply",[[1,"selectedRowId",13,4]],0,0));}));$lazy(C,"LiveLocationMessage",()=>$M("proto.Message.LiveLocationMessage",[[1,"degreesLatitude",0,4],[2,"degreesLongitude",0,4],[3,"accuracyInMeters",3,4],[4,"speedInMps",1,4],[5,"degreesClockwiseFromMagneticNorth",3,4],[6,"caption",13,4],[7,"sequenceNumber",5,4],[8,"timeOffset",3,4],[16,"jpegThumbnail",14,4],[17,"contextInfo",16,4,"proto.ContextInfo"]],0,0));$lazy(C,"LocationMessage",()=>$M("proto.Message.LocationMessage",[[1,"degreesLatitude",0,4],[2,"degreesLongitude",0,4],[3,"name",13,4],[4,"address",13,4],[5,"url",13,4],[6,"isLive",12,4],[7,"accuracyInMeters",3,4],[8,"speedInMps",1,4],[9,"degreesClockwiseFromMagneticNorth",3,4],[11,"comment",13,4],[16,"jpegThumbnail",14,4],[17,"contextInfo",16,4,"proto.ContextInfo"]],0,0));$lazy(C,"MMSThumbnailMetadata",()=>$M("proto.Message.MMSThumbnailMetadata",[[1,"thumbnailDirectPath",13,4],[2,"thumbnailSha256",14,4],[3,"thumbnailEncSha256",14,4],[4,"mediaKey",14,4],[5,"mediaKeyTimestamp",5,4],[6,"thumbnailHeight",3,4],[7,"thumbnailWidth",3,4]],0,0));$lazy(C,"MarkAsVerifiedAction",()=>$M("proto.Message.MarkAsVerifiedAction",[[1,"userJidString",13,4],[2,"verified",12,4],[3,"verifiedIdentityKey",14,4],[4,"actionSeq",6,4]],0,0));$lazy(C,"MessageHistoryBundle",()=>$M("proto.Message.MessageHistoryBundle",[[1,"mimetype",13,4],[2,"fileSha256",14,4],[3,"mediaKey",14,4],[4,"fileEncSha256",14,4],[5,"directPath",13,4],[6,"mediaKeyTimestamp",5,4],[7,"contextInfo",16,4,"proto.ContextInfo"],[8,"messageHistoryMetadata",16,4,"proto.Message.MessageHistoryMetadata"]],0,0));$lazy(C,"MessageHistoryMetadata",()=>$M("proto.Message.MessageHistoryMetadata",[[1,"historyReceivers",13,1],[2,"oldestMessageTimestampInWindow",5,4],[3,"messageCount",5,4],[4,"nonHistoryReceivers",13,1],[5,"oldestMessageTimestampInBundle",5,4],[6,"includesChatTheme",12,4]],0,0));$lazy(C,"MessageHistoryNotice",()=>$M("proto.Message.MessageHistoryNotice",[[1,"contextInfo",16,4,"proto.ContextInfo"],[2,"messageHistoryMetadata",16,4,"proto.Message.MessageHistoryMetadata"],[3,"botHistoryShareSyncMetadata",16,4,"proto.Message.BotHistoryShareSyncMetadata"]],0,0));$lazy(C,"MusicMessage",()=>$M("proto.Message.MusicMessage",[[1,"embeddedMusic",16,4,"proto.EmbeddedMusic"],[2,"songUri",13,4],[3,"artworkUri",13,4],[4,"style",2,4],[5,"contextInfo",16,4,"proto.ContextInfo"],[6,"lyrics",16,4,"proto.Message.MusicMessage.Lyrics"]],0,C=>{$lazy(C,"Lyrics",()=>$M("proto.Message.MusicMessage.Lyrics",[[1,"lines",16,1,"proto.Message.MusicMessage.Lyrics.Line"]],0,C=>{$lazy(C,"Line",()=>$M("proto.Message.MusicMessage.Lyrics.Line",[[1,"startTimeInMs",5,4],[2,"endTimeInMs",5,4],[3,"text",13,4],[4,"wordOffsets",16,1,"proto.Message.MusicMessage.Lyrics.Line.WordOffset"]],0,C=>{$lazy(C,"WordOffset",()=>$M("proto.Message.MusicMessage.Lyrics.Line.WordOffset",[[1,"startIndex",2,4],[2,"endIndex",2,4],[3,"startOffsetMs",5,4],[4,"endOffsetMs",5,4]],0,0));}));}));$lazy(C,"MusicMessageStyle",()=>$E(["UNKNOWN",0,"VINYL",1,"MESSAGE_BUBBLE",2,"LYRICS",3]));}));$lazy(C,"NewsletterAdminInviteMessage",()=>$M("proto.Message.NewsletterAdminInviteMessage",[[1,"newsletterJid",13,4],[2,"newsletterName",13,4],[3,"jpegThumbnail",14,4],[4,"caption",13,4],[5,"inviteExpiration",5,4],[6,"contextInfo",16,4,"proto.ContextInfo"]],0,0));$lazy(C,"NewsletterFollowerInviteMessage",()=>$M("proto.Message.NewsletterFollowerInviteMessage",[[1,"newsletterJid",13,4],[2,"newsletterName",13,4],[3,"jpegThumbnail",14,4],[4,"caption",13,4],[5,"contextInfo",16,4,"proto.ContextInfo"]],0,0));$lazy(C,"OrderMessage",()=>$M("proto.Message.OrderMessage",[[1,"orderId",13,4],[2,"thumbnail",14,4],[3,"itemCount",2,4],[4,"status",15,4,"proto.Message.OrderMessage.OrderStatus"],[5,"surface",15,4,"proto.Message.OrderMessage.OrderSurface"],[6,"message",13,4],[7,"orderTitle",13,4],[8,"sellerJid",13,4],[9,"token",13,4],[10,"totalAmount1000",5,4],[11,"totalCurrencyCode",13,4],[12,"messageVersion",2,4],[13,"orderRequestMessageId",16,4,"proto.MessageKey"],[15,"catalogType",13,4],[17,"contextInfo",16,4,"proto.ContextInfo"]],0,C=>{$lazy(C,"OrderStatus",()=>$E(["INQUIRY",1,"ACCEPTED",2,"DECLINED",3]));$lazy(C,"OrderSurface",()=>$E(["CATALOG",1]));}));$lazy(C,"PaymentDetailsMessage",()=>$M("proto.Message.PaymentDetailsMessage",[[1,"serviceType",15,4,"proto.Message.PaymentDetailsMessage.ServiceType"],[2,"amount",16,4,"proto.Money"],[3,"payeeName",13,4],[4,"payerName",13,4],[5,"transactionTimestampMs",5,4],[6,"transactionId",13,4],[7,"status",15,4,"proto.Message.PaymentDetailsMessage.Status"],[17,"contextInfo",16,4,"proto.ContextInfo"]],0,C=>{$lazy(C,"ServiceType",()=>$E(["UNKNOWN",0,"UPI",1]));$lazy(C,"Status",()=>$E(["STATUS_UNKNOWN",0,"SUCCESS",1]));}));$lazy(C,"PaymentExtendedMetadata",()=>$M("proto.Message.PaymentExtendedMetadata",[[1,"type",3,4],[2,"platform",13,4],[3,"messageParamsJson",13,4]],0,0));$lazy(C,"PaymentInviteMessage",()=>$M("proto.Message.PaymentInviteMessage",[[1,"serviceType",15,4,"proto.Message.PaymentInviteMessage.ServiceType"],[2,"expiryTimestamp",5,4],[3,"incentiveEligible",12,4],[4,"referralId",13,4],[5,"inviteType",15,4,"proto.Message.PaymentInviteMessage.InviteType"]],0,C=>{$lazy(C,"InviteType",()=>$E(["DEFAULT",0,"MAPPER",1]));$lazy(C,"ServiceType",()=>$E(["UNKNOWN",0,"FBPAY",1,"NOVI",2,"UPI",3,"PIX",4]));}));$lazy(C,"PaymentLinkMetadata",()=>$M("proto.Message.PaymentLinkMetadata",[[1,"button",16,4,"proto.Message.PaymentLinkMetadata.PaymentLinkButton"],[2,"header",16,4,"proto.Message.PaymentLinkMetadata.PaymentLinkHeader"],[3,"provider",16,4,"proto.Message.PaymentLinkMetadata.PaymentLinkProvider"]],0,C=>{$lazy(C,"PaymentLinkButton",()=>$M("proto.Message.PaymentLinkMetadata.PaymentLinkButton",[[1,"displayText",13,4]],0,0));$lazy(C,"PaymentLinkHeader",()=>$M("proto.Message.PaymentLinkMetadata.PaymentLinkHeader",[[1,"headerType",15,4,"proto.Message.PaymentLinkMetadata.PaymentLinkHeader.PaymentLinkHeaderType"]],0,C=>{$lazy(C,"PaymentLinkHeaderType",()=>$E(["LINK_PREVIEW",0,"ORDER",1]));}));$lazy(C,"PaymentLinkProvider",()=>$M("proto.Message.PaymentLinkMetadata.PaymentLinkProvider",[[1,"paramsJson",13,4]],0,0));}));$lazy(C,"PaymentReminderMessage",()=>$M("proto.Message.PaymentReminderMessage",[[1,"reminderId",13,4],[2,"instanceId",13,4],[3,"description",13,4],[4,"frequency",15,4,"proto.Message.PaymentReminderMessage.ReminderFrequency"],[5,"status",15,4,"proto.Message.PaymentReminderMessage.ReminderStatus"],[6,"payeeVpa",13,4],[7,"payeeJid",13,4],[8,"payerJid",13,4],[9,"amount",16,4,"proto.Money"]],0,C=>{$lazy(C,"ReminderFrequency",()=>$E(["REMINDER_FREQUENCY_UNKNOWN",0,"WEEKLY",1,"BI_WEEKLY",2,"MONTHLY",3,"QUARTERLY",4]));$lazy(C,"ReminderStatus",()=>$E(["REMINDER_STATUS_UNKNOWN",0,"ACTIVE",1,"CANCELLED_BY_CREATOR",2,"STOPPED_BY_RECEIVER",3,"EXPIRED",4,"PAID",5]));}));$lazy(C,"PeerDataOperationRequestMessage",()=>$M("proto.Message.PeerDataOperationRequestMessage",[[1,"peerDataOperationRequestType",15,4,"proto.Message.PeerDataOperationRequestType"],[2,"requestStickerReupload",16,1,"proto.Message.PeerDataOperationRequestMessage.RequestStickerReupload"],[3,"requestUrlPreview",16,1,"proto.Message.PeerDataOperationRequestMessage.RequestUrlPreview"],[4,"historySyncOnDemandRequest",16,4,"proto.Message.PeerDataOperationRequestMessage.HistorySyncOnDemandRequest"],[5,"placeholderMessageResendRequest",16,1,"proto.Message.PeerDataOperationRequestMessage.PlaceholderMessageResendRequest"],[6,"fullHistorySyncOnDemandRequest",16,4,"proto.Message.PeerDataOperationRequestMessage.FullHistorySyncOnDemandRequest"],[7,"syncdCollectionFatalRecoveryRequest",16,4,"proto.Message.PeerDataOperationRequestMessage.SyncDCollectionFatalRecoveryRequest"],[8,"historySyncChunkRetryRequest",16,4,"proto.Message.PeerDataOperationRequestMessage.HistorySyncChunkRetryRequest"],[9,"galaxyFlowAction",16,4,"proto.Message.PeerDataOperationRequestMessage.GalaxyFlowAction"],[10,"companionCanonicalUserNonceFetchRequest",16,4,"proto.Message.PeerDataOperationRequestMessage.CompanionCanonicalUserNonceFetchRequest"],[11,"bizBroadcastInsightsContactListRequest",16,4,"proto.Message.PeerDataOperationRequestMessage.BizBroadcastInsightsContactListRequest"],[12,"bizBroadcastInsightsRefreshRequest",16,4,"proto.Message.PeerDataOperationRequestMessage.BizBroadcastInsightsRefreshRequest"],[13,"recentConversationsOnDemandRequest",16,4,"proto.Message.PeerDataOperationRequestMessage.RecentConversationsOnDemandRequest"]],0,C=>{$lazy(C,"BizBroadcastInsightsContactListRequest",()=>$M("proto.Message.PeerDataOperationRequestMessage.BizBroadcastInsightsContactListRequest",[[1,"campaignId",13,4]],0,0));$lazy(C,"BizBroadcastInsightsRefreshRequest",()=>$M("proto.Message.PeerDataOperationRequestMessage.BizBroadcastInsightsRefreshRequest",[[1,"campaignId",13,4]],0,0));$lazy(C,"CompanionCanonicalUserNonceFetchRequest",()=>$M("proto.Message.PeerDataOperationRequestMessage.CompanionCanonicalUserNonceFetchRequest",[[1,"registrationTraceId",13,4]],0,0));$lazy(C,"FullHistorySyncOnDemandRequest",()=>$M("proto.Message.PeerDataOperationRequestMessage.FullHistorySyncOnDemandRequest",[[1,"requestMetadata",16,4,"proto.Message.FullHistorySyncOnDemandRequestMetadata"],[2,"historySyncConfig",16,4,"proto.DeviceProps.HistorySyncConfig"],[3,"fullHistorySyncOnDemandConfig",16,4,"proto.Message.FullHistorySyncOnDemandConfig"]],0,0));$lazy(C,"GalaxyFlowAction",()=>$M("proto.Message.PeerDataOperationRequestMessage.GalaxyFlowAction",[[1,"type",15,4,"proto.Message.PeerDataOperationRequestMessage.GalaxyFlowAction.GalaxyFlowActionType"],[2,"flowId",13,4],[3,"stanzaId",13,4],[4,"galaxyFlowDownloadRequestId",13,4],[5,"agmId",13,4]],0,C=>{$lazy(C,"GalaxyFlowActionType",()=>$E(["NOTIFY_LAUNCH",1,"DOWNLOAD_RESPONSES",2]));}));$lazy(C,"HistorySyncChunkRetryRequest",()=>$M("proto.Message.PeerDataOperationRequestMessage.HistorySyncChunkRetryRequest",[[1,"syncType",15,4,"proto.Message.HistorySyncType"],[2,"chunkOrder",3,4],[3,"chunkNotificationId",13,4],[4,"regenerateChunk",12,4]],0,0));$lazy(C,"HistorySyncOnDemandRequest",()=>$M("proto.Message.PeerDataOperationRequestMessage.HistorySyncOnDemandRequest",[[1,"chatJid",13,4],[2,"oldestMsgId",13,4],[3,"oldestMsgFromMe",12,4],[4,"onDemandMsgCount",2,4],[5,"oldestMsgTimestampMs",5,4],[6,"accountLid",13,4],[7,"supportInlineResponse",12,4],[8,"mode",15,4,"proto.Message.PeerDataOperationRequestMessage.HistorySyncOnDemandRequest.Mode"]],0,C=>{$lazy(C,"Mode",()=>$E(["MODE_UNSPECIFIED",0,"INITIAL_REVERSE_HISTORY",1]));}));$lazy(C,"PlaceholderMessageResendRequest",()=>$M("proto.Message.PeerDataOperationRequestMessage.PlaceholderMessageResendRequest",[[1,"messageKey",16,4,"proto.MessageKey"]],0,0));$lazy(C,"RecentConversationsOnDemandRequest",()=>$M("proto.Message.PeerDataOperationRequestMessage.RecentConversationsOnDemandRequest",[[1,"conversationCount",3,4],[2,"messagesPerConversation",3,4]],0,0));$lazy(C,"RequestStickerReupload",()=>$M("proto.Message.PeerDataOperationRequestMessage.RequestStickerReupload",[[1,"fileSha256",13,4]],0,0));$lazy(C,"RequestUrlPreview",()=>$M("proto.Message.PeerDataOperationRequestMessage.RequestUrlPreview",[[1,"url",13,4],[2,"includeHqThumbnail",12,4]],0,0));$lazy(C,"SyncDCollectionFatalRecoveryRequest",()=>$M("proto.Message.PeerDataOperationRequestMessage.SyncDCollectionFatalRecoveryRequest",[[1,"collectionName",13,4],[2,"timestamp",5,4]],0,0));}));$lazy(C,"PeerDataOperationRequestResponseMessage",()=>$M("proto.Message.PeerDataOperationRequestResponseMessage",[[1,"peerDataOperationRequestType",15,4,"proto.Message.PeerDataOperationRequestType"],[2,"stanzaId",13,4],[3,"peerDataOperationResult",16,1,"proto.Message.PeerDataOperationRequestResponseMessage.PeerDataOperationResult"]],0,C=>{$lazy(C,"PeerDataOperationResult",()=>$M("proto.Message.PeerDataOperationRequestResponseMessage.PeerDataOperationResult",[[1,"mediaUploadResult",15,4,"proto.MediaRetryNotification.ResultType"],[2,"stickerMessage",16,4,"proto.Message.StickerMessage"],[3,"linkPreviewResponse",16,4,"proto.Message.PeerDataOperationRequestResponseMessage.PeerDataOperationResult.LinkPreviewResponse"],[4,"placeholderMessageResendResponse",16,4,"proto.Message.PeerDataOperationRequestResponseMessage.PeerDataOperationResult.PlaceholderMessageResendResponse"],[5,"waffleNonceFetchRequestResponse",16,4,"proto.Message.PeerDataOperationRequestResponseMessage.PeerDataOperationResult.WaffleNonceFetchResponse"],[6,"fullHistorySyncOnDemandRequestResponse",16,4,"proto.Message.PeerDataOperationRequestResponseMessage.PeerDataOperationResult.FullHistorySyncOnDemandRequestResponse"],[7,"companionMetaNonceFetchRequestResponse",16,4,"proto.Message.PeerDataOperationRequestResponseMessage.PeerDataOperationResult.CompanionMetaNonceFetchResponse"],[8,"syncdSnapshotFatalRecoveryResponse",16,4,"proto.Message.PeerDataOperationRequestResponseMessage.PeerDataOperationResult.SyncDSnapshotFatalRecoveryResponse"],[9,"companionCanonicalUserNonceFetchRequestResponse",16,4,"proto.Message.PeerDataOperationRequestResponseMessage.PeerDataOperationResult.CompanionCanonicalUserNonceFetchResponse"],[10,"historySyncChunkRetryResponse",16,4,"proto.Message.PeerDataOperationRequestResponseMessage.PeerDataOperationResult.HistorySyncChunkRetryResponse"],[11,"flowResponsesCsvBundle",16,4,"proto.Message.PeerDataOperationRequestResponseMessage.PeerDataOperationResult.FlowResponsesCsvBundle"],[12,"bizBroadcastInsightsContactListResponse",16,4,"proto.Message.PeerDataOperationRequestResponseMessage.PeerDataOperationResult.BizBroadcastInsightsContactListResponse"],[13,"contactRefreshResponse",16,4,"proto.Message.PeerDataOperationRequestResponseMessage.PeerDataOperationResult.ContactRefreshResponse"]],0,C=>{$lazy(C,"BizBroadcastInsightsContactListResponse",()=>$M("proto.Message.PeerDataOperationRequestResponseMessage.PeerDataOperationResult.BizBroadcastInsightsContactListResponse",[[1,"campaignId",13,4],[2,"timestampMs",5,4],[3,"contacts",16,1,"proto.Message.PeerDataOperationRequestResponseMessage.PeerDataOperationResult.BizBroadcastInsightsContactState"]],0,0));$lazy(C,"BizBroadcastInsightsContactState",()=>$M("proto.Message.PeerDataOperationRequestResponseMessage.PeerDataOperationResult.BizBroadcastInsightsContactState",[[1,"contactJid",13,4],[2,"state",15,4,"proto.Message.InsightDeliveryState"]],0,0));$lazy(C,"CompanionCanonicalUserNonceFetchResponse",()=>$M("proto.Message.PeerDataOperationRequestResponseMessage.PeerDataOperationResult.CompanionCanonicalUserNonceFetchResponse",[[1,"nonce",13,4],[2,"waFbid",13,4],[3,"forceRefresh",12,4]],0,0));$lazy(C,"CompanionMetaNonceFetchResponse",()=>$M("proto.Message.PeerDataOperationRequestResponseMessage.PeerDataOperationResult.CompanionMetaNonceFetchResponse",[[1,"nonce",13,4]],0,0));$lazy(C,"ContactRefreshResponse",()=>$M("proto.Message.PeerDataOperationRequestResponseMessage.PeerDataOperationResult.ContactRefreshResponse",[[1,"coveredRequestIds",13,1],[2,"collectionVersion",6,4],[3,"primaryDurationMs",5,4],[4,"uniqueContactCount",3,4]],0,0));$lazy(C,"FlowResponsesCsvBundle",()=>$M("proto.Message.PeerDataOperationRequestResponseMessage.PeerDataOperationResult.FlowResponsesCsvBundle",[[1,"flowId",13,4],[2,"galaxyFlowDownloadRequestId",13,4],[3,"fileName",13,4],[4,"mimetype",13,4],[5,"fileSha256",14,4],[6,"mediaKey",14,4],[7,"fileEncSha256",14,4],[8,"directPath",13,4],[9,"mediaKeyTimestamp",5,4],[10,"fileLength",6,4]],0,0));$lazy(C,"FullHistorySyncOnDemandRequestResponse",()=>$M("proto.Message.PeerDataOperationRequestResponseMessage.PeerDataOperationResult.FullHistorySyncOnDemandRequestResponse",[[1,"requestMetadata",16,4,"proto.Message.FullHistorySyncOnDemandRequestMetadata"],[2,"responseCode",15,4,"proto.Message.PeerDataOperationRequestResponseMessage.PeerDataOperationResult.FullHistorySyncOnDemandResponseCode"]],0,0));$lazy(C,"FullHistorySyncOnDemandResponseCode",()=>$E(["REQUEST_SUCCESS",0,"REQUEST_TIME_EXPIRED",1,"DECLINED_SHARING_HISTORY",2,"GENERIC_ERROR",3,"ERROR_REQUEST_ON_NON_SMB_PRIMARY",4,"ERROR_HOSTED_DEVICE_NOT_CONNECTED",5,"ERROR_HOSTED_DEVICE_LOGIN_TIME_NOT_SET",6,"ERROR_MULTI_PROVIDER_NOT_CONFIGURED",7]));$lazy(C,"HistorySyncChunkRetryResponse",()=>$M("proto.Message.PeerDataOperationRequestResponseMessage.PeerDataOperationResult.HistorySyncChunkRetryResponse",[[1,"syncType",15,4,"proto.Message.HistorySyncType"],[2,"chunkOrder",3,4],[3,"requestId",13,4],[4,"responseCode",15,4,"proto.Message.PeerDataOperationRequestResponseMessage.PeerDataOperationResult.HistorySyncChunkRetryResponseCode"],[5,"canRecover",12,4]],0,0));$lazy(C,"HistorySyncChunkRetryResponseCode",()=>$E(["GENERATION_ERROR",1,"CHUNK_CONSUMED",2,"TIMEOUT",3,"SESSION_EXHAUSTED",4,"CHUNK_EXHAUSTED",5,"DUPLICATED_REQUEST",6]));$lazy(C,"LinkPreviewResponse",()=>$M("proto.Message.PeerDataOperationRequestResponseMessage.PeerDataOperationResult.LinkPreviewResponse",[[1,"url",13,4],[2,"title",13,4],[3,"description",13,4],[4,"thumbData",14,4],[6,"matchText",13,4],[7,"previewType",13,4],[8,"hqThumbnail",16,4,"proto.Message.PeerDataOperationRequestResponseMessage.PeerDataOperationResult.LinkPreviewResponse.LinkPreviewHighQualityThumbnail"],[9,"previewMetadata",16,4,"proto.Message.PeerDataOperationRequestResponseMessage.PeerDataOperationResult.LinkPreviewResponse.PaymentLinkPreviewMetadata"]],0,C=>{$lazy(C,"LinkPreviewHighQualityThumbnail",()=>$M("proto.Message.PeerDataOperationRequestResponseMessage.PeerDataOperationResult.LinkPreviewResponse.LinkPreviewHighQualityThumbnail",[[1,"directPath",13,4],[2,"thumbHash",13,4],[3,"encThumbHash",13,4],[4,"mediaKey",14,4],[5,"mediaKeyTimestampMs",5,4],[6,"thumbWidth",2,4],[7,"thumbHeight",2,4]],0,0));$lazy(C,"PaymentLinkPreviewMetadata",()=>$M("proto.Message.PeerDataOperationRequestResponseMessage.PeerDataOperationResult.LinkPreviewResponse.PaymentLinkPreviewMetadata",[[1,"isBusinessVerified",12,4],[2,"providerName",13,4],[3,"amount",13,4],[4,"offset",13,4],[5,"currency",13,4]],0,0));}));$lazy(C,"PlaceholderMessageResendResponse",()=>$M("proto.Message.PeerDataOperationRequestResponseMessage.PeerDataOperationResult.PlaceholderMessageResendResponse",[[1,"webMessageInfoBytes",14,4]],0,0));$lazy(C,"SyncDSnapshotFatalRecoveryResponse",()=>$M("proto.Message.PeerDataOperationRequestResponseMessage.PeerDataOperationResult.SyncDSnapshotFatalRecoveryResponse",[[1,"collectionSnapshot",14,4],[2,"isCompressed",12,4]],0,0));$lazy(C,"WaffleNonceFetchResponse",()=>$M("proto.Message.PeerDataOperationRequestResponseMessage.PeerDataOperationResult.WaffleNonceFetchResponse",[[1,"nonce",13,4],[2,"waEntFbid",13,4]],0,0));}));}));$lazy(C,"PeerDataOperationRequestType",()=>$E(["UPLOAD_STICKER",0,"SEND_RECENT_STICKER_BOOTSTRAP",1,"GENERATE_LINK_PREVIEW",2,"HISTORY_SYNC_ON_DEMAND",3,"PLACEHOLDER_MESSAGE_RESEND",4,"WAFFLE_LINKING_NONCE_FETCH",5,"FULL_HISTORY_SYNC_ON_DEMAND",6,"COMPANION_META_NONCE_FETCH",7,"COMPANION_SYNCD_SNAPSHOT_FATAL_RECOVERY",8,"COMPANION_CANONICAL_USER_NONCE_FETCH",9,"HISTORY_SYNC_CHUNK_RETRY",10,"GALAXY_FLOW_ACTION",11,"BUSINESS_BROADCAST_INSIGHTS_DELIVERED_TO",12,"BUSINESS_BROADCAST_INSIGHTS_REFRESH",13,"CONTACT_REFRESH_REQUEST",14,"RECENT_CONVERSATIONS_ON_DEMAND_REQUEST",15]));$lazy(C,"PinInChatMessage",()=>$M("proto.Message.PinInChatMessage",[[1,"key",16,4,"proto.MessageKey"],[2,"type",15,4,"proto.Message.PinInChatMessage.Type"],[3,"senderTimestampMs",5,4]],0,C=>{$lazy(C,"Type",()=>$E(["UNKNOWN_TYPE",0,"PIN_FOR_ALL",1,"UNPIN_FOR_ALL",2]));}));$lazy(C,"PlaceholderMessage",()=>$M("proto.Message.PlaceholderMessage",[[1,"type",15,4,"proto.Message.PlaceholderMessage.PlaceholderType"]],0,C=>{$lazy(C,"PlaceholderType",()=>$E(["MASK_LINKED_DEVICES",0]));}));$lazy(C,"PollAddOptionMessage",()=>$M("proto.Message.PollAddOptionMessage",[[1,"pollCreationMessageKey",16,4,"proto.MessageKey"],[2,"addOption",16,4,"proto.Message.PollCreationMessage.Option"],[3,"metadata",16,4,"proto.Message.PollUpdateMessageMetadata"]],0,0));$lazy(C,"PollContentType",()=>$E(["UNKNOWN",0,"TEXT",1,"IMAGE",2]));$lazy(C,"PollCreationMessage",()=>$M("proto.Message.PollCreationMessage",[[1,"encKey",14,4],[2,"name",13,4],[3,"options",16,1,"proto.Message.PollCreationMessage.Option"],[4,"selectableOptionsCount",3,4],[5,"contextInfo",16,4,"proto.ContextInfo"],[6,"pollContentType",15,4,"proto.Message.PollContentType"],[7,"pollType",15,4,"proto.Message.PollType"],[8,"correctAnswer",16,4,"proto.Message.PollCreationMessage.Option"],[9,"endTime",5,4],[10,"hideParticipantName",12,4],[11,"allowAddOption",12,4],[12,"shuffleOptions",12,4]],0,C=>{$lazy(C,"Option",()=>$M("proto.Message.PollCreationMessage.Option",[[1,"optionName",13,4],[2,"optionHash",13,4],[3,"optionDatetime",5,4]],0,0));}));$lazy(C,"PollEncValue",()=>$M("proto.Message.PollEncValue",[[1,"encPayload",14,4],[2,"encIv",14,4]],0,0));$lazy(C,"PollResultSnapshotMessage",()=>$M("proto.Message.PollResultSnapshotMessage",[[1,"name",13,4],[2,"pollVotes",16,1,"proto.Message.PollResultSnapshotMessage.PollVote"],[3,"contextInfo",16,4,"proto.ContextInfo"],[4,"pollType",15,4,"proto.Message.PollType"]],0,C=>{$lazy(C,"PollVote",()=>$M("proto.Message.PollResultSnapshotMessage.PollVote",[[1,"optionName",13,4],[2,"optionVoteCount",5,4]],0,0));}));$lazy(C,"PollType",()=>$E(["POLL",0,"QUIZ",1]));$lazy(C,"PollUpdateMessage",()=>$M("proto.Message.PollUpdateMessage",[[1,"pollCreationMessageKey",16,4,"proto.MessageKey"],[2,"vote",16,4,"proto.Message.PollEncValue"],[3,"metadata",16,4,"proto.Message.PollUpdateMessageMetadata"],[4,"senderTimestampMs",5,4]],0,0));$lazy(C,"PollUpdateMessageMetadata",()=>$M("proto.Message.PollUpdateMessageMetadata",[[1,"pollNameHash",14,4],[2,"lastEditStanzaId",13,4]],0,0));$lazy(C,"PollVoteMessage",()=>$M("proto.Message.PollVoteMessage",[[1,"selectedOptions",14,1]],0,0));$lazy(C,"ProductMessage",()=>$M("proto.Message.ProductMessage",[[1,"product",16,4,"proto.Message.ProductMessage.ProductSnapshot"],[2,"businessOwnerJid",13,4],[4,"catalog",16,4,"proto.Message.ProductMessage.CatalogSnapshot"],[5,"body",13,4],[6,"footer",13,4],[17,"contextInfo",16,4,"proto.ContextInfo"]],0,C=>{$lazy(C,"CatalogSnapshot",()=>$M("proto.Message.ProductMessage.CatalogSnapshot",[[1,"catalogImage",16,4,"proto.Message.ImageMessage"],[2,"title",13,4],[3,"description",13,4]],0,0));$lazy(C,"ProductSnapshot",()=>$M("proto.Message.ProductMessage.ProductSnapshot",[[1,"productImage",16,4,"proto.Message.ImageMessage"],[2,"productId",13,4],[3,"title",13,4],[4,"description",13,4],[5,"currencyCode",13,4],[6,"priceAmount1000",5,4],[7,"retailerId",13,4],[8,"url",13,4],[9,"productImageCount",3,4],[11,"firstImageId",13,4],[12,"salePriceAmount1000",5,4],[13,"signedUrl",13,4]],0,0));}));$lazy(C,"ProtocolMessage",()=>$M("proto.Message.ProtocolMessage",[[1,"key",16,4,"proto.MessageKey"],[2,"type",15,4,"proto.Message.ProtocolMessage.Type"],[4,"ephemeralExpiration",3,4],[5,"ephemeralSettingTimestamp",5,4],[6,"historySyncNotification",16,4,"proto.Message.HistorySyncNotification"],[7,"appStateSyncKeyShare",16,4,"proto.Message.AppStateSyncKeyShare"],[8,"appStateSyncKeyRequest",16,4,"proto.Message.AppStateSyncKeyRequest"],[9,"initialSecurityNotificationSettingSync",16,4,"proto.Message.InitialSecurityNotificationSettingSync"],[10,"appStateFatalExceptionNotification",16,4,"proto.Message.AppStateFatalExceptionNotification"],[11,"disappearingMode",16,4,"proto.DisappearingMode"],[14,"editedMessage",16,4,"proto.Message"],[15,"timestampMs",5,4],[16,"peerDataOperationRequestMessage",16,4,"proto.Message.PeerDataOperationRequestMessage"],[17,"peerDataOperationRequestResponseMessage",16,4,"proto.Message.PeerDataOperationRequestResponseMessage"],[18,"botFeedbackMessage",16,4,"proto.BotFeedbackMessage"],[19,"invokerJid",13,4],[20,"requestWelcomeMessageMetadata",16,4,"proto.Message.RequestWelcomeMessageMetadata"],[21,"mediaNotifyMessage",16,4,"proto.MediaNotifyMessage"],[22,"cloudApiThreadControlNotification",16,4,"proto.Message.CloudAPIThreadControlNotification"],[23,"lidMigrationMappingSyncMessage",16,4,"proto.LIDMigrationMappingSyncMessage"],[24,"limitSharing",16,4,"proto.LimitSharing"],[25,"aiPsiMetadata",14,4],[26,"aiQueryFanout",16,4,"proto.AIQueryFanout"],[27,"memberLabel",16,4,"proto.MemberLabel"],[28,"aiMediaCollectionMessage",16,4,"proto.AIMediaCollectionMessage"],[29,"afterReadDuration",3,4],[30,"chatThemeSetting",16,4,"proto.Message.ChatThemeSetting"],[31,"aiMetadataOperation",16,4,"proto.AIMetadataOperation"],[32,"markAsVerifiedAction",16,4,"proto.Message.MarkAsVerifiedAction"],[33,"coexStateSync",16,4,"proto.CoexStateSync"],[35,"acp2Setting",16,4,"proto.ACP2Setting"],[36,"sharedDeviceContactHashKeyShare",16,4,"proto.Message.SharedDeviceContactHashKeyShare"],[37,"sharedDeviceContactHashKeyRequest",16,4,"proto.Message.SharedDeviceContactHashKeyRequest"],[38,"additionalPromptIds",13,1],[39,"groupRootKeyRequest",16,4,"proto.GroupRootKeyRequest"],[40,"membershipFormKeyFingerprintVerification",16,4,"proto.MembershipFormKeyFingerprintVerification"],[41,"groupRootKeyShare",16,4,"proto.GroupRootKeyShare"],[42,"messageEditDisplayType",15,4,"proto.Message.ProtocolMessage.MessageEditDisplayType"],[43,"draftMessageSync",16,4,"proto.DraftMessageSync"],[44,"companionRecoveryKeyDistribution",16,4,"proto.Message.CompanionRecoveryKeyDistribution"],[45,"wasaPairingConfirm",16,4,"proto.WasaPairingConfirm"]],0,C=>{$lazy(C,"MessageEditDisplayType",()=>$E(["DEFAULT",0,"LINK_PREVIEW_ONLY",1]));$lazy(C,"Type",()=>$E(["REVOKE",0,"EPHEMERAL_SETTING",3,"EPHEMERAL_SYNC_RESPONSE",4,"HISTORY_SYNC_NOTIFICATION",5,"APP_STATE_SYNC_KEY_SHARE",6,"APP_STATE_SYNC_KEY_REQUEST",7,"MSG_FANOUT_BACKFILL_REQUEST",8,"INITIAL_SECURITY_NOTIFICATION_SETTING_SYNC",9,"APP_STATE_FATAL_EXCEPTION_NOTIFICATION",10,"SHARE_PHONE_NUMBER",11,"MESSAGE_EDIT",14,"PEER_DATA_OPERATION_REQUEST_MESSAGE",16,"PEER_DATA_OPERATION_REQUEST_RESPONSE_MESSAGE",17,"REQUEST_WELCOME_MESSAGE",18,"BOT_FEEDBACK_MESSAGE",19,"MEDIA_NOTIFY_MESSAGE",20,"CLOUD_API_THREAD_CONTROL_NOTIFICATION",21,"LID_MIGRATION_MAPPING_SYNC",22,"REMINDER_MESSAGE",23,"BOT_MEMU_ONBOARDING_MESSAGE",24,"STATUS_MENTION_MESSAGE",25,"STOP_GENERATION_MESSAGE",26,"LIMIT_SHARING",27,"AI_PSI_METADATA",28,"AI_QUERY_FANOUT",29,"GROUP_MEMBER_LABEL_CHANGE",30,"AI_MEDIA_COLLECTION_MESSAGE",31,"MESSAGE_UNSCHEDULE",32,"CHAT_THEME_SETTING",34,"AI_METADATA_OPERATION",35,"MARK_AS_VERIFIED_ACTION",36,"COEX_STATE_SYNC",37,"ACP2_SETTING",39,"SHARED_DEVICE_CONTACT_HASH_KEY_SHARE",40,"SHARED_DEVICE_CONTACT_HASH_KEY_REQUEST",41,"GROUP_ROOT_KEY_REQUEST",42,"MEMBERSHIP_FORM_KEY_FINGERPRINT_VERIFICATION",43,"GROUP_ROOT_KEY_SHARE",44,"DRAFT_MESSAGE_SYNC",45,"COMPANION_RECOVERY_KEY_DISTRIBUTION",46,"WASA_PAIRING_CONFIRM",47]));}));$lazy(C,"QuestionResponseMessage",()=>$M("proto.Message.QuestionResponseMessage",[[1,"key",16,4,"proto.MessageKey"],[2,"text",13,4]],0,0));$lazy(C,"ReactionMessage",()=>$M("proto.Message.ReactionMessage",[[1,"key",16,4,"proto.MessageKey"],[2,"text",13,4],[3,"groupingKey",13,4],[4,"senderTimestampMs",5,4]],0,0));$lazy(C,"RequestLocationMessage",()=>$M("proto.Message.RequestLocationMessage",[[1,"contextInfo",16,4,"proto.ContextInfo"]],0,0));$lazy(C,"RequestLocationUpdateMessage",()=>$M("proto.Message.RequestLocationUpdateMessage",[[1,"key",16,4,"proto.MessageKey"],[2,"updateType",15,4,"proto.Message.RequestLocationUpdateMessage.UpdateType"],[3,"senderTimestampMs",5,4]],0,C=>{$lazy(C,"UpdateType",()=>$E(["UNKNOWN",0,"CANCEL",1]));}));$lazy(C,"RequestPaymentMessage",()=>$M("proto.Message.RequestPaymentMessage",[[1,"currencyCodeIso4217",13,4],[2,"amount1000",6,4],[3,"requestFrom",13,4],[4,"noteMessage",16,4,"proto.Message"],[5,"expiryTimestamp",5,4],[6,"amount",16,4,"proto.Money"],[7,"background",16,4,"proto.PaymentBackground"]],0,0));$lazy(C,"RequestPhoneNumberMessage",()=>$M("proto.Message.RequestPhoneNumberMessage",[[1,"contextInfo",16,4,"proto.ContextInfo"]],0,0));$lazy(C,"RequestWelcomeMessageMetadata",()=>$M("proto.Message.RequestWelcomeMessageMetadata",[[1,"localChatState",15,4,"proto.Message.RequestWelcomeMessageMetadata.LocalChatState"],[2,"welcomeTrigger",15,4,"proto.Message.RequestWelcomeMessageMetadata.WelcomeTrigger"],[3,"botAgentMetadata",16,4,"proto.BotAgentMetadata"],[4,"activationVariant",3,4]],0,C=>{$lazy(C,"LocalChatState",()=>$E(["EMPTY",0,"NON_EMPTY",1]));$lazy(C,"WelcomeTrigger",()=>$E(["CHAT_OPEN",0,"COMPANION_PAIRING",1,"NON_META_AI_ACTIVATION",2]));}));$lazy(C,"RootSecretDistributeMessage",()=>$M("proto.Message.RootSecretDistributeMessage",[[1,"chatJid",13,4]],0,0));$lazy(C,"ScheduledCallCreationMessage",()=>$M("proto.Message.ScheduledCallCreationMessage",[[1,"scheduledTimestampMs",5,4],[2,"callType",15,4,"proto.Message.ScheduledCallCreationMessage.CallType"],[3,"title",13,4]],0,C=>{$lazy(C,"CallType",()=>$E(["UNKNOWN",0,"VOICE",1,"VIDEO",2]));}));$lazy(C,"ScheduledCallEditMessage",()=>$M("proto.Message.ScheduledCallEditMessage",[[1,"key",16,4,"proto.MessageKey"],[2,"editType",15,4,"proto.Message.ScheduledCallEditMessage.EditType"]],0,C=>{$lazy(C,"EditType",()=>$E(["UNKNOWN",0,"CANCEL",1]));}));$lazy(C,"SecretEncryptedMessage",()=>$M("proto.Message.SecretEncryptedMessage",[[1,"targetMessageKey",16,4,"proto.MessageKey"],[2,"encPayload",14,4],[3,"encIv",14,4],[4,"secretEncType",15,4,"proto.Message.SecretEncryptedMessage.SecretEncType"],[5,"remoteKeyId",13,4]],0,C=>{$lazy(C,"SecretEncType",()=>$E(["UNKNOWN",0,"EVENT_EDIT",1,"MESSAGE_EDIT",2,"MESSAGE_SCHEDULE",3,"POLL_EDIT",4,"POLL_ADD_OPTION",5]));}));$lazy(C,"SendPaymentMessage",()=>$M("proto.Message.SendPaymentMessage",[[2,"noteMessage",16,4,"proto.Message"],[3,"requestMessageKey",16,4,"proto.MessageKey"],[4,"background",16,4,"proto.PaymentBackground"],[5,"transactionData",13,4],[6,"gift",16,4,"proto.PaymentGift"]],0,0));$lazy(C,"SenderKeyDistributionMessage",()=>$M("proto.Message.SenderKeyDistributionMessage",[[1,"groupId",13,4],[2,"axolotlSenderKeyDistributionMessage",14,4]],0,0));$lazy(C,"SharedDeviceContactHashKey",()=>$M("proto.Message.SharedDeviceContactHashKey",[[1,"epoch",3,4],[2,"kind",15,4,"proto.Message.SharedDeviceContactHashKey.Kind"],[3,"keyData",14,4]],0,C=>{$lazy(C,"Kind",()=>$E(["UNKNOWN",0,"LID",1,"PHONE_NUMBER",2]));}));$lazy(C,"SharedDeviceContactHashKeyRequest",()=>$M("proto.Message.SharedDeviceContactHashKeyRequest",[[1,"knownEpoch",3,4]],0,0));$lazy(C,"SharedDeviceContactHashKeyShare",()=>$M("proto.Message.SharedDeviceContactHashKeyShare",[[1,"keys",16,1,"proto.Message.SharedDeviceContactHashKey"]],0,0));$lazy(C,"SplitPaymentMessage",()=>$M("proto.Message.SplitPaymentMessage",[[1,"splitId",13,4],[2,"totalAmount",16,4,"proto.Money"],[3,"description",13,4],[4,"requesterJid",13,4],[5,"participants",16,1,"proto.Message.SplitPaymentParticipant"],[6,"createdAtMs",5,4],[17,"contextInfo",16,4,"proto.ContextInfo"]],0,0));$lazy(C,"SplitPaymentParticipant",()=>$M("proto.Message.SplitPaymentParticipant",[[1,"jid",13,4],[2,"amount",16,4,"proto.Money"],[3,"status",15,4,"proto.Message.SplitPaymentParticipant.SplitPaymentStatus"]],0,C=>{$lazy(C,"SplitPaymentStatus",()=>$E(["PENDING",0,"PAID",1]));}));$lazy(C,"SplitPaymentUpdateMessage",()=>$M("proto.Message.SplitPaymentUpdateMessage",[[1,"splitId",13,4],[2,"participantJid",13,4]],0,0));$lazy(C,"StatusLinkPreviewMetadata",()=>$M("proto.Message.StatusLinkPreviewMetadata",[[1,"style",15,4,"proto.Message.StatusLinkPreviewMetadata.Style"]],0,C=>{$lazy(C,"Style",()=>$E(["AUTO",0,"COMPACT",1,"FULL",2,"IMMERSIVE",3]));}));$lazy(C,"StatusNotificationMessage",()=>$M("proto.Message.StatusNotificationMessage",[[1,"responseMessageKey",16,4,"proto.MessageKey"],[2,"originalMessageKey",16,4,"proto.MessageKey"],[3,"type",15,4,"proto.Message.StatusNotificationMessage.StatusNotificationType"]],0,C=>{$lazy(C,"StatusNotificationType",()=>$E(["UNKNOWN",0,"STATUS_ADD_YOURS",1,"STATUS_RESHARE",2,"STATUS_QUESTION_ANSWER_RESHARE",3,"STATUS_GROUP_STATUS_REPLY",4]));}));$lazy(C,"StatusQuestionAnswerMessage",()=>$M("proto.Message.StatusQuestionAnswerMessage",[[1,"key",16,4,"proto.MessageKey"],[2,"text",13,4]],0,0));$lazy(C,"StatusQuotedMessage",()=>$M("proto.Message.StatusQuotedMessage",[[1,"type",15,4,"proto.Message.StatusQuotedMessage.StatusQuotedMessageType"],[2,"text",13,4],[3,"thumbnail",14,4],[4,"originalStatusId",16,4,"proto.MessageKey"]],0,C=>{$lazy(C,"StatusQuotedMessageType",()=>$E(["QUESTION_ANSWER",1]));}));$lazy(C,"StatusStickerInteractionMessage",()=>$M("proto.Message.StatusStickerInteractionMessage",[[1,"key",16,4,"proto.MessageKey"],[2,"stickerKey",13,4],[3,"type",15,4,"proto.Message.StatusStickerInteractionMessage.StatusStickerType"]],0,C=>{$lazy(C,"StatusStickerType",()=>$E(["UNKNOWN",0,"REACTION",1]));}));$lazy(C,"StickerMessage",()=>$M("proto.Message.StickerMessage",[[1,"url",13,4],[2,"fileSha256",14,4],[3,"fileEncSha256",14,4],[4,"mediaKey",14,4],[5,"mimetype",13,4],[6,"height",3,4],[7,"width",3,4],[8,"directPath",13,4],[9,"fileLength",6,4],[10,"mediaKeyTimestamp",5,4],[11,"firstFrameLength",3,4],[12,"firstFrameSidecar",14,4],[13,"isAnimated",12,4],[16,"pngThumbnail",14,4],[17,"contextInfo",16,4,"proto.ContextInfo"],[18,"stickerSentTs",5,4],[19,"isAvatar",12,4],[20,"isAiSticker",12,4],[21,"isLottie",12,4],[22,"accessibilityLabel",13,4],[24,"premium",2,4],[25,"emojis",13,4],[26,"audioMessage",16,0,"proto.Message.AudioMessage"]],["audio",["audioMessage"]],0));$lazy(C,"StickerPackMessage",()=>$M("proto.Message.StickerPackMessage",[[1,"stickerPackId",13,4],[2,"name",13,4],[3,"publisher",13,4],[4,"stickers",16,1,"proto.Message.StickerPackMessage.Sticker"],[5,"fileLength",6,4],[6,"fileSha256",14,4],[7,"fileEncSha256",14,4],[8,"mediaKey",14,4],[9,"directPath",13,4],[10,"caption",13,4],[11,"contextInfo",16,4,"proto.ContextInfo"],[12,"packDescription",13,4],[13,"mediaKeyTimestamp",5,4],[14,"trayIconFileName",13,4],[15,"thumbnailDirectPath",13,4],[16,"thumbnailSha256",14,4],[17,"thumbnailEncSha256",14,4],[18,"thumbnailHeight",3,4],[19,"thumbnailWidth",3,4],[20,"imageDataHash",13,4],[21,"stickerPackSize",6,4],[22,"stickerPackOrigin",15,4,"proto.Message.StickerPackMessage.StickerPackOrigin"]],0,C=>{$lazy(C,"Sticker",()=>$M("proto.Message.StickerPackMessage.Sticker",[[1,"fileName",13,4],[2,"isAnimated",12,4],[3,"emojis",13,1],[4,"accessibilityLabel",13,4],[5,"isLottie",12,4],[6,"mimetype",13,4],[7,"premium",2,4],[8,"audio",16,4,"proto.Message.StickerPackMessage.Sticker.Audio"]],0,C=>{$lazy(C,"Audio",()=>$M("proto.Message.StickerPackMessage.Sticker.Audio",[[1,"fileName",13,4],[2,"fileSha256",14,4],[3,"mimetype",13,4],[4,"waveform",14,4]],0,0));}));$lazy(C,"StickerPackOrigin",()=>$E(["FIRST_PARTY",0,"THIRD_PARTY",1,"USER_CREATED",2]));}));$lazy(C,"StickerSyncRMRMessage",()=>$M("proto.Message.StickerSyncRMRMessage",[[1,"filehash",13,1],[2,"rmrSource",13,4],[3,"requestTimestamp",5,4]],0,0));$lazy(C,"TemplateButtonReplyMessage",()=>$M("proto.Message.TemplateButtonReplyMessage",[[1,"selectedId",13,4],[2,"selectedDisplayText",13,4],[3,"contextInfo",16,4,"proto.ContextInfo"],[4,"selectedIndex",3,4],[5,"selectedCarouselCardIndex",3,4]],0,0));$lazy(C,"TemplateMessage",()=>$M("proto.Message.TemplateMessage",[[1,"fourRowTemplate",16,0,"proto.Message.TemplateMessage.FourRowTemplate"],[2,"hydratedFourRowTemplate",16,0,"proto.Message.TemplateMessage.HydratedFourRowTemplate"],[3,"contextInfo",16,4,"proto.ContextInfo"],[4,"hydratedTemplate",16,4,"proto.Message.TemplateMessage.HydratedFourRowTemplate"],[5,"interactiveMessageTemplate",16,0,"proto.Message.InteractiveMessage"],[9,"templateId",13,4]],["format",["fourRowTemplate","hydratedFourRowTemplate","interactiveMessageTemplate"]],C=>{$lazy(C,"FourRowTemplate",()=>$M("proto.Message.TemplateMessage.FourRowTemplate",[[1,"documentMessage",16,0,"proto.Message.DocumentMessage"],[2,"highlyStructuredMessage",16,0,"proto.Message.HighlyStructuredMessage"],[3,"imageMessage",16,0,"proto.Message.ImageMessage"],[4,"videoMessage",16,0,"proto.Message.VideoMessage"],[5,"locationMessage",16,0,"proto.Message.LocationMessage"],[6,"content",16,4,"proto.Message.HighlyStructuredMessage"],[7,"footer",16,4,"proto.Message.HighlyStructuredMessage"],[8,"buttons",16,1,"proto.TemplateButton"]],["title",["documentMessage","highlyStructuredMessage","imageMessage","videoMessage","locationMessage"]],0));$lazy(C,"HydratedFourRowTemplate",()=>$M("proto.Message.TemplateMessage.HydratedFourRowTemplate",[[1,"documentMessage",16,0,"proto.Message.DocumentMessage"],[2,"hydratedTitleText",13,0],[3,"imageMessage",16,0,"proto.Message.ImageMessage"],[4,"videoMessage",16,0,"proto.Message.VideoMessage"],[5,"locationMessage",16,0,"proto.Message.LocationMessage"],[6,"hydratedContentText",13,4],[7,"hydratedFooterText",13,4],[8,"hydratedButtons",16,1,"proto.HydratedTemplateButton"],[9,"templateId",13,4],[10,"maskLinkedDevices",12,4]],["title",["documentMessage","hydratedTitleText","imageMessage","videoMessage","locationMessage"]],0));}));$lazy(C,"URLMetadata",()=>$M("proto.Message.URLMetadata",[[1,"fbExperimentId",3,4]],0,0));$lazy(C,"UpiQrImageMessage",()=>$M("proto.Message.UpiQrImageMessage",[[1,"imageMessage",16,4,"proto.Message.ImageMessage"],[2,"isPaymentRequest",12,4]],0,0));$lazy(C,"VideoEndCard",()=>$M("proto.Message.VideoEndCard",[[1,"username",13,0],[2,"caption",13,0],[3,"thumbnailImageUrl",13,0],[4,"profilePictureUrl",13,0]],0,0));$lazy(C,"VideoMessage",()=>$M("proto.Message.VideoMessage",[[1,"url",13,4],[2,"mimetype",13,4],[3,"fileSha256",14,4],[4,"fileLength",6,4],[5,"seconds",3,4],[6,"mediaKey",14,4],[7,"caption",13,4],[8,"gifPlayback",12,4],[9,"height",3,4],[10,"width",3,4],[11,"fileEncSha256",14,4],[12,"interactiveAnnotations",16,1,"proto.InteractiveAnnotation"],[13,"directPath",13,4],[14,"mediaKeyTimestamp",5,4],[16,"jpegThumbnail",14,4],[17,"contextInfo",16,4,"proto.ContextInfo"],[18,"streamingSidecar",14,4],[19,"gifAttribution",15,4,"proto.Message.VideoMessage.Attribution"],[20,"viewOnce",12,4],[21,"thumbnailDirectPath",13,4],[22,"thumbnailSha256",14,4],[23,"thumbnailEncSha256",14,4],[24,"staticUrl",13,4],[25,"annotations",16,1,"proto.InteractiveAnnotation"],[26,"accessibilityLabel",13,4],[27,"processedVideos",16,1,"proto.ProcessedVideo"],[28,"externalShareFullVideoDurationInSeconds",3,4],[29,"motionPhotoPresentationOffsetMs",6,4],[30,"metadataUrl",13,4],[31,"videoSourceType",15,4,"proto.Message.VideoMessage.VideoSourceType"],[33,"dashManifestUrl",13,4],[34,"smartThumbnailTs",5,4]],0,C=>{$lazy(C,"Attribution",()=>$E(["NONE",0,"GIPHY",1,"TENOR",2,"KLIPY",3]));$lazy(C,"VideoSourceType",()=>$E(["USER_VIDEO",0,"AI_GENERATED",1]));}));$lazy(C,"VpcRequestMessage",()=>$M("proto.Message.VpcRequestMessage",[[1,"payloadSchemaVersion",3,4],[3,"scopeHint",15,4,"proto.Message.VpcRequestMessage.ScopeHint"],[4,"token",14,4]],0,C=>{$lazy(C,"ScopeHint",()=>$E(["UNKNOWN",0,"WA_ONLY",1,"WAFFLE",2,"WA_META_AI",3,"META_AI_ONLY",4,"FOA_ONLY",5]));}));}));
$lazy(proto,"MessageAddOn",()=>$M("proto.MessageAddOn",[[1,"messageAddOnType",15,4,"proto.MessageAddOn.MessageAddOnType"],[2,"messageAddOn",16,4,"proto.Message"],[3,"senderTimestampMs",5,4],[4,"serverTimestampMs",5,4],[5,"status",15,4,"proto.WebMessageInfo.Status"],[6,"addOnContextInfo",16,4,"proto.MessageAddOnContextInfo"],[7,"messageAddOnKey",16,4,"proto.MessageKey"],[8,"legacyMessage",16,4,"proto.LegacyMessage"]],0,C=>{$lazy(C,"MessageAddOnType",()=>$E(["UNDEFINED",0,"REACTION",1,"EVENT_RESPONSE",2,"POLL_UPDATE",3,"PIN_IN_CHAT",4,"REQUEST_LOCATION_UPDATE",5]));}));
$lazy(proto,"MessageAddOnContextInfo",()=>$M("proto.MessageAddOnContextInfo",[[1,"messageAddOnDurationInSecs",3,4],[2,"messageAddOnExpiryType",15,4,"proto.MessageContextInfo.MessageAddonExpiryType"]],0,0));
$lazy(proto,"MessageAssociation",()=>$M("proto.MessageAssociation",[[1,"associationType",15,4,"proto.MessageAssociation.AssociationType"],[2,"parentMessageKey",16,4,"proto.MessageKey"],[3,"messageIndex",2,4]],0,C=>{$lazy(C,"AssociationType",()=>$E(["UNKNOWN",0,"MEDIA_ALBUM",1,"BOT_PLUGIN",2,"EVENT_COVER_IMAGE",3,"STATUS_POLL",4,"HD_VIDEO_DUAL_UPLOAD",5,"STATUS_EXTERNAL_RESHARE",6,"MEDIA_POLL",7,"STATUS_ADD_YOURS",8,"STATUS_NOTIFICATION",9,"HD_IMAGE_DUAL_UPLOAD",10,"STICKER_ANNOTATION",11,"MOTION_PHOTO",12,"STATUS_LINK_ACTION",13,"VIEW_ALL_REPLIES",14,"STATUS_ADD_YOURS_AI_IMAGINE",15,"STATUS_QUESTION",16,"STATUS_ADD_YOURS_DIWALI",17,"STATUS_REACTION",18,"HEVC_VIDEO_DUAL_UPLOAD",19,"POLL_ADD_OPTION",20,"AV1_VIDEO_DUAL_UPLOAD",21,"STREAMED_HD_VIDEO_DUAL_UPLOAD",22,"ORIGINAL_VIDEO_DUAL_UPLOAD",23,"ORIGINAL_IMAGE_DUAL_UPLOAD",24,"STREAMED_HEVC_VIDEO_DUAL_UPLOAD",25,"AVIF_IMAGE_DUAL_UPLOAD",26]));}));
$lazy(proto,"MessageContextInfo",()=>$M("proto.MessageContextInfo",[[1,"deviceListMetadata",16,4,"proto.DeviceListMetadata"],[2,"deviceListMetadataVersion",2,4],[3,"messageSecret",14,4],[4,"paddingBytes",14,4],[5,"messageAddOnDurationInSecs",3,4],[6,"botMessageSecret",14,4],[7,"botMetadata",16,4,"proto.BotMetadata"],[8,"reportingTokenVersion",2,4],[9,"messageAddOnExpiryType",15,4,"proto.MessageContextInfo.MessageAddonExpiryType"],[10,"messageAssociation",16,4,"proto.MessageAssociation"],[11,"capiCreatedGroup",12,4],[12,"supportPayload",13,4],[13,"limitSharing",16,4,"proto.LimitSharing"],[14,"limitSharingV2",16,4,"proto.LimitSharing"],[15,"threadId",16,1,"proto.ThreadID"],[16,"weblinkRenderConfig",15,4,"proto.WebLinkRenderConfig"],[17,"teeBotMetadata",14,4],[18,"accountEncryptionAttestation",16,4,"proto.NonE2EEAttestation"],[19,"associatedPrimaryIdentityKey",14,4],[20,"teeContextAnchorMessageId",13,4],[21,"acp2Setting",16,4,"proto.ACP2Setting"],[23,"chatModeFutureProof",16,4,"proto.Message.ChatModeFutureProof"]],0,C=>{$lazy(C,"MessageAddonExpiryType",()=>$E(["STATIC",1,"DEPENDENT_ON_PARENT",2]));}));
$lazy(proto,"MessageKey",()=>$M("proto.MessageKey",[[1,"remoteJid",13,4],[2,"fromMe",12,4],[3,"id",13,4],[4,"participant",13,4]],0,0));
$lazy(proto,"MessageSecretMessage",()=>$M("proto.MessageSecretMessage",[[1,"version",9,4],[2,"encIv",14,4],[3,"encPayload",14,4]],0,0));
$lazy(proto,"Money",()=>$M("proto.Money",[[1,"value",5,4],[2,"offset",3,4],[3,"currencyCode",13,4]],0,0));
$lazy(proto,"MsgOpaqueData",()=>$M("proto.MsgOpaqueData",[[1,"body",13,4],[3,"caption",13,4],[5,"lng",0,4],[6,"isLive",12,4],[7,"lat",0,4],[8,"paymentAmount1000",2,4],[9,"paymentNoteMsgBody",13,4],[11,"matchedText",13,4],[12,"title",13,4],[13,"description",13,4],[14,"futureproofBuffer",14,4],[15,"clientUrl",13,4],[16,"loc",13,4],[17,"pollName",13,4],[18,"pollOptions",16,1,"proto.MsgOpaqueData.PollOption"],[20,"pollSelectableOptionsCount",3,4],[21,"messageSecret",14,4],[22,"senderTimestampMs",5,4],[23,"pollUpdateParentKey",13,4],[24,"encPollVote",16,4,"proto.PollEncValue"],[25,"encReactionTargetMessageKey",13,4],[26,"encReactionEncPayload",14,4],[27,"encReactionEncIv",14,4],[28,"isSentCagPollCreation",12,4],[29,"botMessageSecret",14,4],[30,"targetMessageKey",13,4],[31,"encPayload",14,4],[32,"encIv",14,4],[33,"eventName",13,4],[34,"isEventCanceled",12,4],[35,"eventDescription",13,4],[36,"eventJoinLink",13,4],[37,"eventStartTime",5,4],[38,"eventLocation",16,4,"proto.MsgOpaqueData.EventLocation"],[40,"eventEndTime",5,4],[41,"pollVotesSnapshot",16,4,"proto.MsgOpaqueData.PollVotesSnapshot"],[42,"pollContentType",15,4,"proto.MsgOpaqueData.PollContentType"],[43,"plainProtobufBytes",14,4],[44,"eventIsScheduledCall",12,4],[45,"eventExtraGuestsAllowed",12,4],[46,"pollType",15,4,"proto.MsgOpaqueData.PollType"],[47,"correctOptionIndex",2,4],[48,"quarantineExtractedText",13,4],[49,"pollEndTime",5,4],[50,"pollHideVoterNames",12,4],[51,"originalSelfAuthor",13,4],[52,"pollAllowAddOption",12,4],[53,"sharableEventInviteId",13,4],[54,"sharableEventInviteTitle",13,4],[55,"sharableEventInviteStartTime",5,4],[56,"sharableEventInviteEndTime",5,4],[57,"sharableEventInviteCaption",13,4],[58,"sharableEventInviteIsCanceled",12,4],[59,"sharableEventInviteJpegThumbnail",14,4],[60,"sharableEventInviteCallLink",13,4],[61,"mediaPngThumbnail",13,4],[62,"qrUrl",13,4],[63,"musicData",16,4,"proto.MsgOpaqueData.MusicData"],[64,"pollAddedOptionName",13,4],[65,"sharableEventInviteStatus",13,4],[66,"sharableEventInviteLocationName",13,4],[67,"sharableEventInviteCoverImageHandle",13,4],[68,"sharableEventInviteLastUpdatedTsUsec",5,4],[69,"reportingTokenContentInfo",16,4,"proto.MsgOpaqueData.ReportingTokenContentInfo"],[70,"pollShuffleOptions",12,4],[71,"openingEncryptionNoticeOrigin",15,4,"proto.MsgOpaqueData.OpeningEncryptionNoticeOrigin"]],0,C=>{$lazy(C,"EventLocation",()=>$M("proto.MsgOpaqueData.EventLocation",[[1,"degreesLatitude",0,4],[2,"degreesLongitude",0,4],[3,"name",13,4],[4,"address",13,4],[5,"url",13,4],[6,"jpegThumbnail",14,4]],0,0));$lazy(C,"MusicData",()=>$M("proto.MsgOpaqueData.MusicData",[[1,"musicContentMediaId",13,4],[2,"songId",13,4],[3,"author",13,4],[4,"title",13,4],[5,"songUri",13,4],[6,"artworkUri",13,4],[7,"style",2,4],[8,"songStartTimeMs",2,4],[9,"clipDurationMs",2,4],[10,"isExplicit",12,4],[11,"countryBlocklist",14,4],[12,"artistAttribution",13,4],[13,"artworkDirectPath",13,4],[14,"artworkSha256",14,4],[15,"artworkEncSha256",14,4],[16,"artworkMediaKey",14,4],[17,"consumptionCheckedAtS",5,4],[18,"isAvailableForConsumption",12,4],[19,"lyrics",16,1,"proto.MsgOpaqueData.MusicData.LyricsLine"],[20,"lyricsConfirmedAtS",5,4]],0,C=>{$lazy(C,"LyricsLine",()=>$M("proto.MsgOpaqueData.MusicData.LyricsLine",[[1,"startTimeMs",2,4],[2,"endTimeMs",2,4],[3,"text",13,4],[4,"wordOffsets",16,1,"proto.MsgOpaqueData.MusicData.LyricsLine.WordOffset"]],0,C=>{$lazy(C,"WordOffset",()=>$M("proto.MsgOpaqueData.MusicData.LyricsLine.WordOffset",[[1,"startIndex",2,4],[2,"endIndex",2,4],[3,"startOffsetMs",2,4],[4,"endOffsetMs",2,4]],0,0));}));}));$lazy(C,"OpeningEncryptionNoticeOrigin",()=>$E(["UNKNOWN",0,"WEB",1,"OMITTED_HISTORY",2]));$lazy(C,"PollContentType",()=>$E(["UNKNOWN",0,"TEXT",1,"IMAGE",2]));$lazy(C,"PollOption",()=>$M("proto.MsgOpaqueData.PollOption",[[1,"name",13,4],[2,"hash",13,4],[3,"addOptionMsgKey",13,4],[4,"localId",3,4],[5,"addOptionMsgT",3,4],[6,"authoredIndex",3,4]],0,0));$lazy(C,"PollType",()=>$E(["POLL",0,"QUIZ",1]));$lazy(C,"PollVoteSnapshot",()=>$M("proto.MsgOpaqueData.PollVoteSnapshot",[[1,"option",16,4,"proto.MsgOpaqueData.PollOption"],[2,"optionVoteCount",2,4]],0,0));$lazy(C,"PollVotesSnapshot",()=>$M("proto.MsgOpaqueData.PollVotesSnapshot",[[1,"pollVotes",16,1,"proto.MsgOpaqueData.PollVoteSnapshot"]],0,0));$lazy(C,"ReportingTokenContentInfo",()=>$M("proto.MsgOpaqueData.ReportingTokenContentInfo",[[1,"content",14,4],[2,"version",3,4]],0,0));}));
$lazy(proto,"MsgRowOpaqueData",()=>$M("proto.MsgRowOpaqueData",[[1,"currentMsg",16,4,"proto.MsgOpaqueData"],[2,"quotedMsg",16,4,"proto.MsgOpaqueData"]],0,0));
$lazy(proto,"MutationProps",()=>$E(["STAR_ACTION",2,"CONTACT_ACTION",3,"MUTE_ACTION",4,"PIN_ACTION",5,"SECURITY_NOTIFICATION_SETTING",6,"PUSH_NAME_SETTING",7,"QUICK_REPLY_ACTION",8,"RECENT_EMOJI_WEIGHTS_ACTION",11,"LABEL_MESSAGE_ACTION",13,"LABEL_EDIT_ACTION",14,"LABEL_ASSOCIATION_ACTION",15,"LOCALE_SETTING",16,"ARCHIVE_CHAT_ACTION",17,"DELETE_MESSAGE_FOR_ME_ACTION",18,"KEY_EXPIRATION",19,"MARK_CHAT_AS_READ_ACTION",20,"CLEAR_CHAT_ACTION",21,"DELETE_CHAT_ACTION",22,"UNARCHIVE_CHATS_SETTING",23,"PRIMARY_FEATURE",24,"ANDROID_UNSUPPORTED_ACTIONS",26,"AGENT_ACTION",27,"SUBSCRIPTION_ACTION",28,"USER_STATUS_MUTE_ACTION",29,"TIME_FORMAT_ACTION",30,"NUX_ACTION",31,"PRIMARY_VERSION_ACTION",32,"STICKER_ACTION",33,"REMOVE_RECENT_STICKER_ACTION",34,"CHAT_ASSIGNMENT",35,"CHAT_ASSIGNMENT_OPENED_STATUS",36,"PN_FOR_LID_CHAT_ACTION",37,"MARKETING_MESSAGE_ACTION",38,"MARKETING_MESSAGE_BROADCAST_ACTION",39,"EXTERNAL_WEB_BETA_ACTION",40,"PRIVACY_SETTING_RELAY_ALL_CALLS",41,"CALL_LOG_ACTION",42,"UGC_BOT",43,"STATUS_PRIVACY",44,"BOT_WELCOME_REQUEST_ACTION",45,"DELETE_INDIVIDUAL_CALL_LOG",46,"LABEL_REORDERING_ACTION",47,"PAYMENT_INFO_ACTION",48,"CUSTOM_PAYMENT_METHODS_ACTION",49,"LOCK_CHAT_ACTION",50,"CHAT_LOCK_SETTINGS",51,"WAMO_USER_IDENTIFIER_ACTION",52,"PRIVACY_SETTING_DISABLE_LINK_PREVIEWS_ACTION",53,"DEVICE_CAPABILITIES",54,"NOTE_EDIT_ACTION",55,"FAVORITES_ACTION",56,"MERCHANT_PAYMENT_PARTNER_ACTION",57,"WAFFLE_ACCOUNT_LINK_STATE_ACTION",58,"USERNAME_CHAT_START_MODE",59,"NOTIFICATION_ACTIVITY_SETTING_ACTION",60,"LID_CONTACT_ACTION",61,"CTWA_PER_CUSTOMER_DATA_SHARING_ACTION",62,"PAYMENT_TOS_ACTION",63,"PRIVACY_SETTING_CHANNELS_PERSONALISED_RECOMMENDATION_ACTION",64,"BUSINESS_BROADCAST_ASSOCIATION_ACTION",65,"DETECTED_OUTCOMES_STATUS_ACTION",66,"MAIBA_AI_FEATURES_CONTROL_ACTION",68,"BUSINESS_BROADCAST_LIST_ACTION",69,"MUSIC_USER_ID_ACTION",70,"STATUS_POST_OPT_IN_NOTIFICATION_PREFERENCES_ACTION",71,"AVATAR_UPDATED_ACTION",72,"GALAXY_FLOW_ACTION",73,"PRIVATE_PROCESSING_SETTING_ACTION",74,"NEWSLETTER_SAVED_INTERESTS_ACTION",75,"AI_THREAD_RENAME_ACTION",76,"INTERACTIVE_MESSAGE_ACTION",77,"SETTINGS_SYNC_ACTION",78,"OUT_CONTACT_ACTION",79,"NCT_SALT_SYNC_ACTION",80,"BUSINESS_BROADCAST_CAMPAIGN_ACTION",81,"BUSINESS_BROADCAST_INSIGHTS_ACTION",82,"CUSTOMER_DATA_ACTION",83,"SUBSCRIPTIONS_SYNC_V2_ACTION",84,"THREAD_PIN_ACTION",85,"AUTO_ORGANIZE_BUSINESS_CHAT_SETTING",86,"BIZ_AI_SETTINGS_NUDGE_ACTION",87,"COEX_V2_VERSION_ACTION",88,"WASA_ROOT_SECRET_ACTION",89,"BUBBLE_LOCK_MESSAGE_ACTION",90,"LABEL_SUBLIST_ACTION",91,"DEVICE_CAPABILITIES_V2",92,"CTWA_MESSAGE_RECEIVED_ACTION",93,"SHARED_DEVICE_ALLOWLIST_ACTION",94,"CONTACT_MANAGER_METADATA_ACTION",95,"BUSINESS_FOLDER_ACTIVATION_ACTION",96,"GROUP_HISTORY_TOGGLE_ACTION",97,"BB_PRO_PENDING_CUSTOMER_BASE_ACTION",98,"COMMUNITY_NESTING_STATE_ACTION",99,"SHARED_DEVICE_SECRET_ACTION",100,"HATCH_CVM_SECRET_ACTION",101,"BUSINESS_FOLDER_CHAT_PREFERENCE_ACTION",102,"TEE_CLUSTER_ASSIGNMENT_ACTION",103,"CHANNELS_FOLDER_CHAT_PREFERENCE_ACTION",104,"LABEL_SCHEDULE_ACTION",105,"SHARE_OWN_PN",10001,"BUSINESS_BROADCAST_ACTION",10002,"AI_THREAD_DELETE_ACTION",10003]));
$lazy(proto,"NoiseCertificate",()=>$M("proto.NoiseCertificate",[[1,"details",14,4],[2,"signature",14,4]],0,C=>{$lazy(C,"Details",()=>$M("proto.NoiseCertificate.Details",[[1,"serial",3,4],[2,"issuer",13,4],[3,"expires",6,4],[4,"subject",13,4],[5,"key",14,4]],0,0));}));
$lazy(proto,"NonE2EEAttestation",()=>$M("proto.NonE2EEAttestation",[[1,"accountType",15,4,"proto.NonE2EEAttestation.AccountType"]],0,C=>{$lazy(C,"AccountType",()=>$E(["E2EE",0,"HYBRID_E2EE",1,"NON_E2EE",2]));}));
$lazy(proto,"NotificationMessageInfo",()=>$M("proto.NotificationMessageInfo",[[1,"key",16,4,"proto.MessageKey"],[2,"message",16,4,"proto.Message"],[3,"messageTimestamp",6,4],[4,"participant",13,4]],0,0));
$lazy(proto,"NotificationSettings",()=>$M("proto.NotificationSettings",[[1,"messageVibrate",13,4],[2,"messagePopup",13,4],[3,"messageLight",13,4],[4,"lowPriorityNotifications",12,4],[5,"reactionsMuted",12,4],[6,"callVibrate",13,4]],0,0));
$lazy(proto,"OmittedConversationMetadata",()=>$M("proto.OmittedConversationMetadata",[[1,"snapshotId",13,4],[2,"snapshotTimestampMs",6,4],[3,"batchIndex",3,4],[4,"batchCount",3,4],[5,"complete",12,4],[6,"conversations",16,1,"proto.Conversation"]],0,0));
$lazy(proto,"PairingRequest",()=>$M("proto.PairingRequest",[[1,"companionPublicKey",14,4],[2,"companionIdentityKey",14,4],[3,"advSecret",14,4]],0,0));
$lazy(proto,"PastParticipant",()=>$M("proto.PastParticipant",[[1,"userJid",13,4],[2,"leaveReason",15,4,"proto.PastParticipant.LeaveReason"],[3,"leaveTs",6,4]],0,C=>{$lazy(C,"LeaveReason",()=>$E(["LEFT",0,"REMOVED",1]));}));
$lazy(proto,"PastParticipants",()=>$M("proto.PastParticipants",[[1,"groupJid",13,4],[2,"pastParticipants",16,1,"proto.PastParticipant"]],0,0));
$lazy(proto,"PatchDebugData",()=>$M("proto.PatchDebugData",[[1,"currentLthash",14,4],[2,"newLthash",14,4],[3,"patchVersion",14,4],[4,"collectionName",14,4],[5,"firstFourBytesFromAHashOfSnapshotMacKey",14,4],[6,"newLthashSubtract",14,4],[7,"numberAdd",2,4],[8,"numberRemove",2,4],[9,"numberOverride",2,4],[10,"senderPlatform",15,4,"proto.PatchDebugData.Platform"],[11,"isSenderPrimary",12,4]],0,C=>{$lazy(C,"Platform",()=>$E(["ANDROID",0,"SMBA",1,"IPHONE",2,"SMBI",3,"WEB",4,"UWP",5,"DARWIN",6,"IPAD",7,"WEAROS",8,"WASG",9,"WEARM",10,"CAPI",11]));}));
$lazy(proto,"PaymentBackground",()=>$M("proto.PaymentBackground",[[1,"id",13,4],[2,"fileLength",6,4],[3,"width",3,4],[4,"height",3,4],[5,"mimetype",13,4],[6,"placeholderArgb",8,4],[7,"textArgb",8,4],[8,"subtextArgb",8,4],[9,"mediaData",16,4,"proto.PaymentBackground.MediaData"],[10,"type",15,4,"proto.PaymentBackground.Type"]],0,C=>{$lazy(C,"MediaData",()=>$M("proto.PaymentBackground.MediaData",[[1,"mediaKey",14,4],[2,"mediaKeyTimestamp",5,4],[3,"fileSha256",14,4],[4,"fileEncSha256",14,4],[5,"directPath",13,4]],0,0));$lazy(C,"Type",()=>$E(["UNKNOWN",0,"DEFAULT",1]));}));
$lazy(proto,"PaymentGift",()=>$M("proto.PaymentGift",[[1,"version",3,4],[2,"look",13,4],[3,"design",3,4],[4,"seed",5,4],[5,"occasion",15,4,"proto.PaymentGift.Occasion"]],0,C=>{$lazy(C,"Occasion",()=>$E(["UNKNOWN",0,"BIRTHDAY",1,"NEW_YEAR",2,"CHRISTMAS",3]));}));
$lazy(proto,"PaymentInfo",()=>$M("proto.PaymentInfo",[[1,"currencyDeprecated",15,4,"proto.PaymentInfo.Currency"],[2,"amount1000",6,4],[3,"receiverJid",13,4],[4,"status",15,4,"proto.PaymentInfo.Status"],[5,"transactionTimestamp",6,4],[6,"requestMessageKey",16,4,"proto.MessageKey"],[7,"expiryTimestamp",6,4],[8,"futureproofed",12,4],[9,"currency",13,4],[10,"txnStatus",15,4,"proto.PaymentInfo.TxnStatus"],[11,"useNoviFiatFormat",12,4],[12,"primaryAmount",16,4,"proto.Money"],[13,"exchangeAmount",16,4,"proto.Money"]],0,C=>{$lazy(C,"Currency",()=>$E(["UNKNOWN_CURRENCY",0,"INR",1]));$lazy(C,"Status",()=>$E(["UNKNOWN_STATUS",0,"PROCESSING",1,"SENT",2,"NEED_TO_ACCEPT",3,"COMPLETE",4,"COULD_NOT_COMPLETE",5,"REFUNDED",6,"EXPIRED",7,"REJECTED",8,"CANCELLED",9,"WAITING_FOR_PAYER",10,"WAITING",11]));$lazy(C,"TxnStatus",()=>$E(["UNKNOWN",0,"PENDING_SETUP",1,"PENDING_RECEIVER_SETUP",2,"INIT",3,"SUCCESS",4,"COMPLETED",5,"FAILED",6,"FAILED_RISK",7,"FAILED_PROCESSING",8,"FAILED_RECEIVER_PROCESSING",9,"FAILED_DA",10,"FAILED_DA_FINAL",11,"REFUNDED_TXN",12,"REFUND_FAILED",13,"REFUND_FAILED_PROCESSING",14,"REFUND_FAILED_DA",15,"EXPIRED_TXN",16,"AUTH_CANCELED",17,"AUTH_CANCEL_FAILED_PROCESSING",18,"AUTH_CANCEL_FAILED",19,"COLLECT_INIT",20,"COLLECT_SUCCESS",21,"COLLECT_FAILED",22,"COLLECT_FAILED_RISK",23,"COLLECT_REJECTED",24,"COLLECT_EXPIRED",25,"COLLECT_CANCELED",26,"COLLECT_CANCELLING",27,"IN_REVIEW",28,"REVERSAL_SUCCESS",29,"REVERSAL_PENDING",30,"REFUND_PENDING",31]));}));
$lazy(proto,"PhoneNumberToLIDMapping",()=>$M("proto.PhoneNumberToLIDMapping",[[1,"pnJid",13,4],[2,"lidJid",13,4]],0,0));
$lazy(proto,"PhotoChange",()=>$M("proto.PhotoChange",[[1,"oldPhoto",14,4],[2,"newPhoto",14,4],[3,"newPhotoId",3,4]],0,0));
$lazy(proto,"PinInChat",()=>$M("proto.PinInChat",[[1,"type",15,4,"proto.PinInChat.Type"],[2,"key",16,4,"proto.MessageKey"],[3,"senderTimestampMs",5,4],[4,"serverTimestampMs",5,4],[5,"messageAddOnContextInfo",16,4,"proto.MessageAddOnContextInfo"]],0,C=>{$lazy(C,"Type",()=>$E(["UNKNOWN_TYPE",0,"PIN_FOR_ALL",1,"UNPIN_FOR_ALL",2]));}));
$lazy(proto,"Point",()=>$M("proto.Point",[[1,"xDeprecated",2,4],[2,"yDeprecated",2,4],[3,"x",0,4],[4,"y",0,4]],0,0));
$lazy(proto,"PollAdditionalMetadata",()=>$M("proto.PollAdditionalMetadata",[[1,"pollInvalidated",12,4],[2,"pollNameHashHistory",16,1,"proto.PollAdditionalMetadata.PollNameHashHistoryEntry"],[3,"originalOptions",16,1,"proto.Message.PollCreationMessage.Option"],[4,"pollOptionReplayEntries",16,1,"proto.PollAdditionalMetadata.PollOptionReplayEntry"],[5,"pollOptionReplayBase",16,4,"proto.PollAdditionalMetadata.PollOptionReplayBase"]],0,C=>{$lazy(C,"PollNameHashHistoryEntry",()=>$M("proto.PollAdditionalMetadata.PollNameHashHistoryEntry",[[1,"editStanzaId",13,4],[2,"pollNameHash",14,4]],0,0));$lazy(C,"PollOptionReplayBase",()=>$M("proto.PollAdditionalMetadata.PollOptionReplayBase",[[1,"boundaryTimestampMs",5,4],[2,"editTimestampMs",5,4],[3,"options",16,1,"proto.PollAdditionalMetadata.PollOptionReplayBase.Option"]],0,C=>{$lazy(C,"Option",()=>$M("proto.PollAdditionalMetadata.PollOptionReplayBase.Option",[[1,"optionHash",14,4],[2,"enteredTimestampMs",5,4],[3,"addMessageKey",16,4,"proto.MessageKey"]],0,0));}));$lazy(C,"PollOptionReplayEntry",()=>$M("proto.PollAdditionalMetadata.PollOptionReplayEntry",[[1,"type",15,4,"proto.PollAdditionalMetadata.PollOptionReplayEntry.Type"],[2,"messageKey",16,4,"proto.MessageKey"],[3,"serverTimestampMs",5,4],[4,"editTimestampMs",5,4],[5,"optionHashes",14,1],[6,"revokedMessageKey",16,4,"proto.MessageKey"]],0,C=>{$lazy(C,"Type",()=>$E(["UNKNOWN",0,"EDIT",1,"ADD",2,"REVOKE",3]));}));}));
$lazy(proto,"PollEncValue",()=>$M("proto.PollEncValue",[[1,"encPayload",14,4],[2,"encIv",14,4]],0,0));
$lazy(proto,"PollUpdate",()=>$M("proto.PollUpdate",[[1,"pollUpdateMessageKey",16,4,"proto.MessageKey"],[2,"vote",16,4,"proto.Message.PollVoteMessage"],[3,"senderTimestampMs",5,4],[4,"serverTimestampMs",5,4],[5,"unread",12,4],[6,"metadata",16,4,"proto.Message.PollUpdateMessageMetadata"]],0,0));
$lazy(proto,"PreKeyRecordStructure",()=>$M("proto.PreKeyRecordStructure",[[1,"id",3,4],[2,"publicKey",14,4],[3,"privateKey",14,4]],0,0));
$lazy(proto,"PreKeySignalMessage",()=>$M("proto.PreKeySignalMessage",[[1,"preKeyId",3,4],[2,"baseKey",14,4],[3,"identityKey",14,4],[4,"message",14,4],[5,"registrationId",3,4],[6,"signedPreKeyId",3,4],[7,"kyberPreKeyId",3,4],[8,"kyberCiphertext",14,4]],0,0));
$lazy(proto,"PremiumMessageInfo",()=>$M("proto.PremiumMessageInfo",[[1,"serverCampaignId",13,4]],0,0));
$lazy(proto,"PrimaryEphemeralIdentity",()=>$M("proto.PrimaryEphemeralIdentity",[[1,"publicKey",14,4],[2,"nonce",14,4],[3,"selectedSuite",15,4,"proto.ShortcakeSuite"],[4,"handoffSkip",12,4]],0,0));
$lazy(proto,"PrimaryPayload",()=>$M("proto.PrimaryPayload",[[16,"primaryEphemeralIdentity",14,4],[17,"shortcakeMessage2",14,4]],0,0));
$lazy(proto,"PrivacySystemMessage",()=>$E(["E2EE_MSG",1,"NE2EE_SELF",2,"NE2EE_OTHER",3]));
$lazy(proto,"ProcessedVideo",()=>$M("proto.ProcessedVideo",[[1,"directPath",13,4],[2,"fileSha256",14,4],[3,"height",3,4],[4,"width",3,4],[5,"fileLength",6,4],[6,"bitrate",3,4],[7,"quality",15,4,"proto.ProcessedVideo.VideoQuality"],[8,"capabilities",13,1]],0,C=>{$lazy(C,"VideoQuality",()=>$E(["UNDEFINED",0,"LOW",1,"MID",2,"HIGH",3]));}));
$lazy(proto,"ProloguePayload",()=>$M("proto.ProloguePayload",[[1,"companionEphemeralIdentity",14,4],[2,"commitment",16,4,"proto.CompanionCommitment"],[3,"shortcakeMessage1",14,4]],0,0));
$lazy(proto,"Pushname",()=>$M("proto.Pushname",[[1,"id",13,4],[2,"pushname",13,4]],0,0));
$lazy(proto,"QuarantinedMessage",()=>$M("proto.QuarantinedMessage",[[1,"originalData",14,4],[2,"extractedText",13,4]],0,0));
$lazy(proto,"Reaction",()=>$M("proto.Reaction",[[1,"key",16,4,"proto.MessageKey"],[2,"text",13,4],[3,"groupingKey",13,4],[4,"senderTimestampMs",5,4],[5,"unread",12,4]],0,0));
$lazy(proto,"RecentEmojiWeight",()=>$M("proto.RecentEmojiWeight",[[1,"emoji",13,4],[2,"weight",1,4]],0,0));
$lazy(proto,"RecordStructure",()=>$M("proto.RecordStructure",[[1,"currentSession",16,4,"proto.SessionStructure"],[2,"previousSessions",16,1,"proto.SessionStructure"]],0,0));
$lazy(proto,"ReportingTokenInfo",()=>$M("proto.ReportingTokenInfo",[[1,"reportingTag",14,4],[2,"reportingTagTimestamp",6,4]],0,0));
$lazy(proto,"ScheduledMessageMetadata",()=>$M("proto.ScheduledMessageMetadata",[[1,"revealKeyId",13,4],[2,"revealKey",14,4],[3,"scheduledTime",6,4]],0,0));
$lazy(proto,"SenderKeyDistributionMessage",()=>$M("proto.SenderKeyDistributionMessage",[[1,"id",3,4],[2,"iteration",3,4],[3,"chainKey",14,4],[4,"signingKey",14,4]],0,0));
$lazy(proto,"SenderKeyMessage",()=>$M("proto.SenderKeyMessage",[[1,"id",3,4],[2,"iteration",3,4],[3,"ciphertext",14,4]],0,0));
$lazy(proto,"SenderKeyRecordStructure",()=>$M("proto.SenderKeyRecordStructure",[[1,"senderKeyStates",16,1,"proto.SenderKeyStateStructure"]],0,0));
$lazy(proto,"SenderKeyStateStructure",()=>$M("proto.SenderKeyStateStructure",[[1,"senderKeyId",3,4],[2,"senderChainKey",16,4,"proto.SenderKeyStateStructure.SenderChainKey"],[3,"senderSigningKey",16,4,"proto.SenderKeyStateStructure.SenderSigningKey"],[4,"senderMessageKeys",16,1,"proto.SenderKeyStateStructure.SenderMessageKey"]],0,C=>{$lazy(C,"SenderChainKey",()=>$M("proto.SenderKeyStateStructure.SenderChainKey",[[1,"iteration",3,4],[2,"seed",14,4]],0,0));$lazy(C,"SenderMessageKey",()=>$M("proto.SenderKeyStateStructure.SenderMessageKey",[[1,"iteration",3,4],[2,"seed",14,4]],0,0));$lazy(C,"SenderSigningKey",()=>$M("proto.SenderKeyStateStructure.SenderSigningKey",[[1,"public",14,4],[2,"private",14,4]],0,0));}));
$lazy(proto,"ServerErrorReceipt",()=>$M("proto.ServerErrorReceipt",[[1,"stanzaId",13,4],[2,"keepMediaKey",12,4]],0,0));
$lazy(proto,"SessionStructure",()=>$M("proto.SessionStructure",[[1,"sessionVersion",3,4],[2,"localIdentityPublic",14,4],[3,"remoteIdentityPublic",14,4],[4,"rootKey",14,4],[5,"previousCounter",3,4],[6,"senderChain",16,4,"proto.SessionStructure.Chain"],[7,"receiverChains",16,1,"proto.SessionStructure.Chain"],[8,"pendingKeyExchange",16,4,"proto.SessionStructure.PendingKeyExchange"],[9,"pendingPreKey",16,4,"proto.SessionStructure.PendingPreKey"],[10,"remoteRegistrationId",3,4],[11,"localRegistrationId",3,4],[12,"needsRefresh",12,4],[13,"aliceBaseKey",14,4]],0,C=>{$lazy(C,"Chain",()=>$M("proto.SessionStructure.Chain",[[1,"senderRatchetKey",14,4],[2,"senderRatchetKeyPrivate",14,4],[3,"chainKey",16,4,"proto.SessionStructure.Chain.ChainKey"],[4,"messageKeys",16,1,"proto.SessionStructure.Chain.MessageKey"]],0,C=>{$lazy(C,"ChainKey",()=>$M("proto.SessionStructure.Chain.ChainKey",[[1,"index",3,4],[2,"key",14,4]],0,0));$lazy(C,"MessageKey",()=>$M("proto.SessionStructure.Chain.MessageKey",[[1,"index",3,4],[2,"cipherKey",14,4],[3,"macKey",14,4],[4,"iv",14,4]],0,0));}));$lazy(C,"PendingKeyExchange",()=>$M("proto.SessionStructure.PendingKeyExchange",[[1,"sequence",3,4],[2,"localBaseKey",14,4],[3,"localBaseKeyPrivate",14,4],[4,"localRatchetKey",14,4],[5,"localRatchetKeyPrivate",14,4],[7,"localIdentityKey",14,4],[8,"localIdentityKeyPrivate",14,4]],0,0));$lazy(C,"PendingPreKey",()=>$M("proto.SessionStructure.PendingPreKey",[[1,"preKeyId",3,4],[2,"baseKey",14,4],[3,"signedPreKeyId",2,4],[4,"kyberPreKeyId",3,4],[5,"kyberCiphertext",14,4]],0,0));}));
$lazy(proto,"SessionTransparencyMetadata",()=>$M("proto.SessionTransparencyMetadata",[[1,"disclaimerText",13,4],[2,"hcaId",13,4],[3,"sessionTransparencyType",15,4,"proto.SessionTransparencyType"]],0,0));
$lazy(proto,"SessionTransparencyType",()=>$E(["UNKNOWN_TYPE",0,"NY_AI_SAFETY_DISCLAIMER",1]));
$lazy(proto,"ShortcakeSuite",()=>$E(["XWING",1]));
$lazy(proto,"SignalMessage",()=>$M("proto.SignalMessage",[[1,"ratchetKey",14,4],[2,"counter",3,4],[3,"previousCounter",3,4],[4,"ciphertext",14,4]],0,0));
$lazy(proto,"SignedPreKeyRecordStructure",()=>$M("proto.SignedPreKeyRecordStructure",[[1,"id",3,4],[2,"publicKey",14,4],[3,"privateKey",14,4],[4,"signature",14,4],[5,"timestamp",10,4]],0,0));
$lazy(proto,"StatusAttribution",()=>$M("proto.StatusAttribution",[[1,"type",15,4,"proto.StatusAttribution.Type"],[2,"actionUrl",13,4],[3,"statusReshare",16,0,"proto.StatusAttribution.StatusReshare"],[4,"externalShare",16,0,"proto.StatusAttribution.ExternalShare"],[5,"music",16,0,"proto.StatusAttribution.Music"],[6,"groupStatus",16,0,"proto.StatusAttribution.GroupStatus"],[7,"rlAttribution",16,0,"proto.StatusAttribution.RLAttribution"],[8,"aiCreatedAttribution",16,0,"proto.StatusAttribution.AiCreatedAttribution"],[9,"statusTemplate",16,0,"proto.StatusAttribution.StatusTemplate"]],["attributionData",["statusReshare","externalShare","music","groupStatus","rlAttribution","aiCreatedAttribution","statusTemplate"]],C=>{$lazy(C,"AiCreatedAttribution",()=>$M("proto.StatusAttribution.AiCreatedAttribution",[[1,"source",15,4,"proto.StatusAttribution.AiCreatedAttribution.Source"]],0,C=>{$lazy(C,"Source",()=>$E(["UNKNOWN",0,"STATUS_MIMICRY",1]));}));$lazy(C,"ExternalShare",()=>$M("proto.StatusAttribution.ExternalShare",[[1,"actionUrl",13,4],[2,"source",15,4,"proto.StatusAttribution.ExternalShare.Source"],[3,"duration",2,4],[4,"actionFallbackUrl",13,4]],0,C=>{$lazy(C,"Source",()=>$E(["UNKNOWN",0,"INSTAGRAM",1,"FACEBOOK",2,"MESSENGER",3,"SPOTIFY",4,"YOUTUBE",5,"PINTEREST",6,"THREADS",7,"APPLE_MUSIC",8,"SHARECHAT",9,"GOOGLE_PHOTOS",10,"SOUNDCLOUD",11,"SHAZAM",12,"PICSART",13]));}));$lazy(C,"GroupStatus",()=>$M("proto.StatusAttribution.GroupStatus",[[1,"authorJid",13,4]],0,0));$lazy(C,"Music",()=>$M("proto.StatusAttribution.Music",[[1,"authorName",13,4],[2,"songId",13,4],[3,"title",13,4],[4,"author",13,4],[5,"artistAttribution",13,4],[6,"isExplicit",12,4]],0,0));$lazy(C,"RLAttribution",()=>$M("proto.StatusAttribution.RLAttribution",[[1,"source",15,4,"proto.StatusAttribution.RLAttribution.Source"]],0,C=>{$lazy(C,"Source",()=>$E(["UNKNOWN",0,"RAY_BAN_META_GLASSES",1,"OAKLEY_META_GLASSES",2,"HYPERNOVA_GLASSES",3,"META_GLASSES",4]));}));$lazy(C,"StatusReshare",()=>$M("proto.StatusAttribution.StatusReshare",[[1,"source",15,4,"proto.StatusAttribution.StatusReshare.Source"],[2,"metadata",16,4,"proto.StatusAttribution.StatusReshare.Metadata"]],0,C=>{$lazy(C,"Metadata",()=>$M("proto.StatusAttribution.StatusReshare.Metadata",[[1,"duration",2,4],[2,"channelJid",13,4],[3,"channelMessageId",2,4],[4,"hasMultipleReshares",12,4]],0,0));$lazy(C,"Source",()=>$E(["UNKNOWN",0,"INTERNAL_RESHARE",1,"MENTION_RESHARE",2,"CHANNEL_RESHARE",3,"FORWARD",4]));}));$lazy(C,"StatusTemplate",()=>$M("proto.StatusAttribution.StatusTemplate",[[1,"templateId",13,4],[2,"templateName",13,4],[3,"thumbnailUrl",13,4],[4,"isAiGenerated",12,4],[5,"categoryId",13,4]],0,0));$lazy(C,"Type",()=>$E(["UNKNOWN",0,"RESHARE",1,"EXTERNAL_SHARE",2,"MUSIC",3,"STATUS_MENTION",4,"GROUP_STATUS",5,"RL_ATTRIBUTION",6,"AI_CREATED",7,"LAYOUTS",8,"NEWSLETTER_STATUS",9,"STATUS_CLOSE_SHARING",10,"PAID_PARTNERSHIP",11,"USERNAME_STATUS",12,"STATUS_TEMPLATES",13]));}));
$lazy(proto,"StatusMentionMessage",()=>$M("proto.StatusMentionMessage",[[1,"quotedStatus",16,4,"proto.Message"]],0,0));
$lazy(proto,"StatusPSA",()=>$M("proto.StatusPSA",[[44,"campaignId",6,0],[45,"campaignExpirationTimestamp",6,4]],0,0));
$lazy(proto,"StatusPixKey",()=>$M("proto.StatusPixKey",[[1,"key",13,4],[2,"keyType",15,4,"proto.StatusPixKey.KeyType"],[3,"displayName",13,4]],0,C=>{$lazy(C,"KeyType",()=>$E(["UNKNOWN",0,"CPF",1,"CNPJ",2,"PHONE",3,"EMAIL",4,"EVP",5]));}));
$lazy(proto,"StickerAudio",()=>$M("proto.StickerAudio",[[1,"url",13,4],[2,"mimetype",13,4],[3,"fileSha256",14,4],[4,"fileLength",6,4],[5,"seconds",3,4],[7,"mediaKey",14,4],[8,"fileEncSha256",14,4],[9,"directPath",13,4],[10,"mediaKeyTimestamp",5,4],[19,"waveform",14,4]],0,0));
$lazy(proto,"StickerMetadata",()=>$M("proto.StickerMetadata",[[1,"url",13,4],[2,"fileSha256",14,4],[3,"fileEncSha256",14,4],[4,"mediaKey",14,4],[5,"mimetype",13,4],[6,"height",3,4],[7,"width",3,4],[8,"directPath",13,4],[9,"fileLength",6,4],[10,"weight",1,4],[11,"lastStickerSentTs",5,4],[12,"isLottie",12,4],[13,"imageHash",13,4],[14,"isAvatarSticker",12,4],[15,"audio",16,4,"proto.StickerAudio"]],0,0));
$lazy(proto,"SyncActionData",()=>$M("proto.SyncActionData",[[1,"index",14,4],[2,"value",16,4,"proto.SyncActionValue"],[3,"padding",14,4],[4,"version",2,4]],0,0));
$lazy(proto,"SyncActionValue",()=>$M("proto.SyncActionValue",[[1,"timestamp",5,4],[2,"starAction",16,4,"proto.SyncActionValue.StarAction"],[3,"contactAction",16,4,"proto.SyncActionValue.ContactAction"],[4,"muteAction",16,4,"proto.SyncActionValue.MuteAction"],[5,"pinAction",16,4,"proto.SyncActionValue.PinAction"],[7,"pushNameSetting",16,4,"proto.SyncActionValue.PushNameSetting"],[8,"quickReplyAction",16,4,"proto.SyncActionValue.QuickReplyAction"],[11,"recentEmojiWeightsAction",16,4,"proto.SyncActionValue.RecentEmojiWeightsAction"],[14,"labelEditAction",16,4,"proto.SyncActionValue.LabelEditAction"],[15,"labelAssociationAction",16,4,"proto.SyncActionValue.LabelAssociationAction"],[16,"localeSetting",16,4,"proto.SyncActionValue.LocaleSetting"],[17,"archiveChatAction",16,4,"proto.SyncActionValue.ArchiveChatAction"],[18,"deleteMessageForMeAction",16,4,"proto.SyncActionValue.DeleteMessageForMeAction"],[19,"keyExpiration",16,4,"proto.SyncActionValue.KeyExpiration"],[20,"markChatAsReadAction",16,4,"proto.SyncActionValue.MarkChatAsReadAction"],[21,"clearChatAction",16,4,"proto.SyncActionValue.ClearChatAction"],[22,"deleteChatAction",16,4,"proto.SyncActionValue.DeleteChatAction"],[23,"unarchiveChatsSetting",16,4,"proto.SyncActionValue.UnarchiveChatsSetting"],[24,"primaryFeature",16,4,"proto.SyncActionValue.PrimaryFeature"],[26,"androidUnsupportedActions",16,4,"proto.SyncActionValue.AndroidUnsupportedActions"],[27,"agentAction",16,4,"proto.SyncActionValue.AgentAction"],[28,"subscriptionAction",16,4,"proto.SyncActionValue.SubscriptionAction"],[29,"userStatusMuteAction",16,4,"proto.SyncActionValue.UserStatusMuteAction"],[30,"timeFormatAction",16,4,"proto.SyncActionValue.TimeFormatAction"],[31,"nuxAction",16,4,"proto.SyncActionValue.NuxAction"],[32,"primaryVersionAction",16,4,"proto.SyncActionValue.PrimaryVersionAction"],[33,"stickerAction",16,4,"proto.SyncActionValue.StickerAction"],[34,"removeRecentStickerAction",16,4,"proto.SyncActionValue.RemoveRecentStickerAction"],[35,"chatAssignment",16,4,"proto.SyncActionValue.ChatAssignmentAction"],[36,"chatAssignmentOpenedStatus",16,4,"proto.SyncActionValue.ChatAssignmentOpenedStatusAction"],[37,"pnForLidChatAction",16,4,"proto.SyncActionValue.PnForLidChatAction"],[38,"marketingMessageAction",16,4,"proto.SyncActionValue.MarketingMessageAction"],[39,"marketingMessageBroadcastAction",16,4,"proto.SyncActionValue.MarketingMessageBroadcastAction"],[40,"externalWebBetaAction",16,4,"proto.SyncActionValue.ExternalWebBetaAction"],[41,"privacySettingRelayAllCalls",16,4,"proto.SyncActionValue.PrivacySettingRelayAllCalls"],[42,"callLogAction",16,4,"proto.SyncActionValue.CallLogAction"],[43,"ugcBot",16,4,"proto.SyncActionValue.UGCBot"],[44,"statusPrivacy",16,4,"proto.SyncActionValue.StatusPrivacyAction"],[45,"botWelcomeRequestAction",16,4,"proto.SyncActionValue.BotWelcomeRequestAction"],[46,"deleteIndividualCallLog",16,4,"proto.SyncActionValue.DeleteIndividualCallLogAction"],[47,"labelReorderingAction",16,4,"proto.SyncActionValue.LabelReorderingAction"],[48,"paymentInfoAction",16,4,"proto.SyncActionValue.PaymentInfoAction"],[49,"customPaymentMethodsAction",16,4,"proto.SyncActionValue.CustomPaymentMethodsAction"],[50,"lockChatAction",16,4,"proto.SyncActionValue.LockChatAction"],[51,"chatLockSettings",16,4,"proto.ChatLockSettings"],[52,"wamoUserIdentifierAction",16,4,"proto.SyncActionValue.WamoUserIdentifierAction"],[53,"privacySettingDisableLinkPreviewsAction",16,4,"proto.SyncActionValue.PrivacySettingDisableLinkPreviewsAction"],[54,"deviceCapabilities",16,4,"proto.DeviceCapabilities"],[55,"noteEditAction",16,4,"proto.SyncActionValue.NoteEditAction"],[56,"favoritesAction",16,4,"proto.SyncActionValue.FavoritesAction"],[57,"merchantPaymentPartnerAction",16,4,"proto.SyncActionValue.MerchantPaymentPartnerAction"],[58,"waffleAccountLinkStateAction",16,4,"proto.SyncActionValue.WaffleAccountLinkStateAction"],[59,"usernameChatStartMode",16,4,"proto.SyncActionValue.UsernameChatStartModeAction"],[60,"notificationActivitySettingAction",16,4,"proto.SyncActionValue.NotificationActivitySettingAction"],[61,"lidContactAction",16,4,"proto.SyncActionValue.LidContactAction"],[62,"ctwaPerCustomerDataSharingAction",16,4,"proto.SyncActionValue.CtwaPerCustomerDataSharingAction"],[63,"paymentTosAction",16,4,"proto.SyncActionValue.PaymentTosAction"],[64,"privacySettingChannelsPersonalisedRecommendationAction",16,4,"proto.SyncActionValue.PrivacySettingChannelsPersonalisedRecommendationAction"],[66,"detectedOutcomesStatusAction",16,4,"proto.SyncActionValue.DetectedOutcomesStatusAction"],[68,"maibaAiFeaturesControlAction",16,4,"proto.SyncActionValue.MaibaAIFeaturesControlAction"],[69,"businessBroadcastListAction",16,4,"proto.SyncActionValue.BusinessBroadcastListAction"],[70,"musicUserIdAction",16,4,"proto.SyncActionValue.MusicUserIdAction"],[71,"statusPostOptInNotificationPreferencesAction",16,4,"proto.SyncActionValue.StatusPostOptInNotificationPreferencesAction"],[72,"avatarUpdatedAction",16,4,"proto.SyncActionValue.AvatarUpdatedAction"],[74,"privateProcessingSettingAction",16,4,"proto.SyncActionValue.PrivateProcessingSettingAction"],[75,"newsletterSavedInterestsAction",16,4,"proto.SyncActionValue.NewsletterSavedInterestsAction"],[76,"aiThreadRenameAction",16,4,"proto.SyncActionValue.AiThreadRenameAction"],[77,"interactiveMessageAction",16,4,"proto.SyncActionValue.InteractiveMessageAction"],[78,"settingsSyncAction",16,4,"proto.SyncActionValue.SettingsSyncAction"],[79,"outContactAction",16,4,"proto.SyncActionValue.OutContactAction"],[80,"nctSaltSyncAction",16,4,"proto.SyncActionValue.NctSaltSyncAction"],[81,"businessBroadcastCampaignAction",16,4,"proto.SyncActionValue.BusinessBroadcastCampaignAction"],[82,"businessBroadcastInsightsAction",16,4,"proto.SyncActionValue.BusinessBroadcastInsightsAction"],[83,"customerDataAction",16,4,"proto.SyncActionValue.CustomerDataAction"],[84,"subscriptionsSyncV2Action",16,4,"proto.SyncActionValue.SubscriptionsSyncV2Action"],[85,"threadPinAction",16,4,"proto.SyncActionValue.ThreadPinAction"],[86,"autoOrganizeBusinessChatSetting",16,4,"proto.SyncActionValue.AutoOrganizeBusinessChatSetting"],[87,"bizAiSettingsNudgeAction",16,4,"proto.SyncActionValue.BizAISettingsNudgeAction"],[88,"coexV2VersionAction",16,4,"proto.SyncActionValue.CoexV2VersionAction"],[89,"wasaRootSecretAction",16,4,"proto.SyncActionValue.WASARootSecretAction"],[90,"bubbleLockMessageAction",16,4,"proto.SyncActionValue.BubbleLockMessageAction"],[91,"labelSublistAction",16,4,"proto.SyncActionValue.LabelSublistAction"],[92,"deviceCapabilitiesV2",16,4,"proto.DeviceCapabilities"],[93,"ctwaMessageReceivedAction",16,4,"proto.SyncActionValue.CtwaMessageReceivedAction"],[94,"sharedDeviceAllowlistAction",16,4,"proto.SyncActionValue.SharedDeviceAllowlistAction"],[95,"contactManagerMetadataAction",16,4,"proto.SyncActionValue.ContactManagerMetadataAction"],[96,"businessFolderActivationAction",16,4,"proto.SyncActionValue.BusinessFolderActivationAction"],[97,"groupHistoryToggleAction",16,4,"proto.SyncActionValue.GroupHistoryToggleAction"],[98,"bbProPendingCustomerBaseAction",16,4,"proto.SyncActionValue.BBProPendingCustomerBaseAction"],[99,"communityNestingStateAction",16,4,"proto.SyncActionValue.CommunityNestingStateAction"],[100,"sharedDeviceSecretAction",16,4,"proto.SyncActionValue.SharedDeviceSecretAction"],[101,"hatchCvmSecretAction",16,4,"proto.SyncActionValue.HatchCVMSecretAction"],[102,"businessFolderChatPreferenceAction",16,4,"proto.SyncActionValue.BusinessFolderChatPreferenceAction"],[103,"teeClusterAssignmentAction",16,4,"proto.SyncActionValue.TeeClusterAssignmentAction"],[104,"channelsFolderChatPreferenceAction",16,4,"proto.SyncActionValue.ChannelsFolderChatPreferenceAction"],[105,"labelScheduleAction",16,4,"proto.SyncActionValue.LabelScheduleAction"]],0,C=>{$lazy(C,"AgentAction",()=>$M("proto.SyncActionValue.AgentAction",[[1,"name",13,4],[2,"deviceId",2,4],[3,"isDeleted",12,4]],0,0));$lazy(C,"AiThreadRenameAction",()=>$M("proto.SyncActionValue.AiThreadRenameAction",[[1,"newTitle",13,4]],0,0));$lazy(C,"AndroidUnsupportedActions",()=>$M("proto.SyncActionValue.AndroidUnsupportedActions",[[1,"allowed",12,4]],0,0));$lazy(C,"ArchiveChatAction",()=>$M("proto.SyncActionValue.ArchiveChatAction",[[1,"archived",12,4],[2,"messageRange",16,4,"proto.SyncActionValue.SyncActionMessageRange"]],0,0));$lazy(C,"AutoOrganizeBusinessChatSetting",()=>$M("proto.SyncActionValue.AutoOrganizeBusinessChatSetting",[[1,"autoOrganize",12,4]],0,0));$lazy(C,"AvatarUpdatedAction",()=>$M("proto.SyncActionValue.AvatarUpdatedAction",[[1,"eventType",15,4,"proto.SyncActionValue.AvatarUpdatedAction.AvatarEventType"],[2,"recentAvatarStickers",16,1,"proto.SyncActionValue.StickerAction"]],0,C=>{$lazy(C,"AvatarEventType",()=>$E(["UPDATED",0,"CREATED",1,"DELETED",2]));}));$lazy(C,"BBProPendingCustomerBaseAction",()=>$M("proto.SyncActionValue.BBProPendingCustomerBaseAction",[[1,"pending",12,4]],0,0));$lazy(C,"BizAISettingsNudgeAction",()=>$M("proto.SyncActionValue.BizAISettingsNudgeAction",[[1,"category",15,4,"proto.SyncActionValue.BizAISettingsNudgeAction.BizAISettingsCategory"],[2,"version",5,4],[3,"updatedAtMs",5,4]],0,C=>{$lazy(C,"BizAISettingsCategory",()=>$E(["UNKNOWN",0,"INSTRUCTIONS",1,"RESPONSE_SETTINGS",2,"EXAMPLE_RESPONSES",3,"KNOWLEDGE",4,"LEAD_GEN",5,"HANDOFF_REMOVAL_TIMING",6]));}));$lazy(C,"BotWelcomeRequestAction",()=>$M("proto.SyncActionValue.BotWelcomeRequestAction",[[1,"isSent",12,4]],0,0));$lazy(C,"BroadcastListParticipant",()=>$M("proto.SyncActionValue.BroadcastListParticipant",[[1,"lidJid",13,0],[2,"pnJid",13,4]],0,0));$lazy(C,"BubbleLockMessageAction",()=>$M("proto.SyncActionValue.BubbleLockMessageAction",[[1,"locked",12,4]],0,0));$lazy(C,"BusinessBroadcastAssociationAction",()=>$M("proto.SyncActionValue.BusinessBroadcastAssociationAction",[[1,"deleted",12,4]],0,0));$lazy(C,"BusinessBroadcastCampaignAction",()=>$M("proto.SyncActionValue.BusinessBroadcastCampaignAction",[[1,"deviceId",2,4],[2,"adId",13,4],[3,"name",13,4],[4,"msgId",13,4],[5,"broadcastJid",13,4],[6,"reservedQuota",2,4],[7,"scheduledTimestamp",5,4],[8,"createTimestamp",5,4],[9,"status",15,4,"proto.SyncActionValue.BusinessBroadcastCampaignStatus"],[10,"bbProStatus",15,4,"proto.SyncActionValue.BusinessBroadcastCampaignBBProStatus"],[11,"customAudienceFbid",13,4]],0,0));$lazy(C,"BusinessBroadcastCampaignBBProStatus",()=>$E(["BB_PRO_ACTIVE",1,"BB_PRO_COMPLETED",2,"BB_PRO_IN_DRAFT",3,"BB_PRO_IN_REVIEW",4,"BB_PRO_NOT_SENDING",5,"BB_PRO_OFF",6,"BB_PRO_REJECTED",7,"BB_PRO_SCHEDULED",8,"BB_PRO_SENDING_LIMITED",9,"BB_PRO_PROCESSING",10]));$lazy(C,"BusinessBroadcastCampaignStatus",()=>$E(["DRAFT",1,"SCHEDULED",2,"PROCESSING",3,"FAILED",4,"SENT",5]));$lazy(C,"BusinessBroadcastInsightsAction",()=>$M("proto.SyncActionValue.BusinessBroadcastInsightsAction",[[1,"recipientCount",2,4],[2,"deliveredCount",2,4],[3,"readCount",2,4],[4,"repliedCount",2,4],[5,"quickReplyCount",2,4]],0,0));$lazy(C,"BusinessBroadcastListAction",()=>$M("proto.SyncActionValue.BusinessBroadcastListAction",[[1,"deleted",12,4],[2,"participants",16,1,"proto.SyncActionValue.BroadcastListParticipant"],[3,"listName",13,4],[4,"labelIds",13,1],[5,"audienceExpression",13,4],[6,"customAudienceFbid",13,4]],0,0));$lazy(C,"BusinessFolderActivationAction",()=>$M("proto.SyncActionValue.BusinessFolderActivationAction",[[1,"activated",12,4]],0,0));$lazy(C,"BusinessFolderChatPreferenceAction",()=>$M("proto.SyncActionValue.BusinessFolderChatPreferenceAction",[[1,"preference",15,4,"proto.SyncActionValue.BusinessFolderChatPreferenceAction.BusinessFolderChatPreference"]],0,C=>{$lazy(C,"BusinessFolderChatPreference",()=>$E(["BUSINESS_FOLDER_CHAT_PREFERENCE_UNKNOWN",0,"BUSINESS_FOLDER_CHAT_PREFERENCE_NONE",1,"BUSINESS_FOLDER_CHAT_PREFERENCE_INBOX",2,"BUSINESS_FOLDER_CHAT_PREFERENCE_BUSINESS",3]));}));$lazy(C,"CallLogAction",()=>$M("proto.SyncActionValue.CallLogAction",[[1,"callLogRecord",16,4,"proto.CallLogRecord"]],0,0));$lazy(C,"ChannelsFolderChatPreferenceAction",()=>$M("proto.SyncActionValue.ChannelsFolderChatPreferenceAction",[[1,"preference",15,4,"proto.SyncActionValue.ChannelsFolderChatPreferenceAction.ChannelsFolderChatPreference"]],0,C=>{$lazy(C,"ChannelsFolderChatPreference",()=>$E(["CHANNELS_FOLDER_CHAT_PREFERENCE_UNKNOWN",0,"CHANNELS_FOLDER_CHAT_PREFERENCE_FOLDER_ONLY",1,"CHANNELS_FOLDER_CHAT_PREFERENCE_ALL_CHATS",2]));}));$lazy(C,"ChatAssignmentAction",()=>$M("proto.SyncActionValue.ChatAssignmentAction",[[1,"deviceAgentId",13,4]],0,0));$lazy(C,"ChatAssignmentOpenedStatusAction",()=>$M("proto.SyncActionValue.ChatAssignmentOpenedStatusAction",[[1,"chatOpened",12,4]],0,0));$lazy(C,"ClearChatAction",()=>$M("proto.SyncActionValue.ClearChatAction",[[1,"messageRange",16,4,"proto.SyncActionValue.SyncActionMessageRange"]],0,0));$lazy(C,"CoexV2VersionAction",()=>$M("proto.SyncActionValue.CoexV2VersionAction",[[1,"version",6,4]],0,0));$lazy(C,"CommunityNestingStateAction",()=>$M("proto.SyncActionValue.CommunityNestingStateAction",[[1,"nestingState",15,4,"proto.SyncActionValue.CommunityNestingStateAction.NestingState"]],0,C=>{$lazy(C,"NestingState",()=>$E(["PLATFORM_DEFAULT",0,"NESTED",1,"UNNESTED",2]));}));$lazy(C,"ContactAction",()=>$M("proto.SyncActionValue.ContactAction",[[1,"fullName",13,4],[2,"firstName",13,4],[3,"lidJid",13,4],[4,"saveOnPrimaryAddressbook",12,4],[5,"pnJid",13,4],[6,"username",13,4],[7,"birthday",13,4],[8,"nonE2EeType",2,4]],0,0));$lazy(C,"ContactManagerMetadataAction",()=>$M("proto.SyncActionValue.ContactManagerMetadataAction",[[1,"isHidden",12,4]],0,0));$lazy(C,"CtwaMessageReceivedAction",()=>$M("proto.SyncActionValue.CtwaMessageReceivedAction",[[1,"isCtwaMessageReceived",12,4]],0,0));$lazy(C,"CtwaPerCustomerDataSharingAction",()=>$M("proto.SyncActionValue.CtwaPerCustomerDataSharingAction",[[1,"isCtwaPerCustomerDataSharingEnabled",12,4]],0,0));$lazy(C,"CustomPaymentMethod",()=>$M("proto.SyncActionValue.CustomPaymentMethod",[[1,"credentialId",13,0],[2,"country",13,0],[3,"type",13,0],[4,"metadata",16,1,"proto.SyncActionValue.CustomPaymentMethodMetadata"]],0,0));$lazy(C,"CustomPaymentMethodMetadata",()=>$M("proto.SyncActionValue.CustomPaymentMethodMetadata",[[1,"key",13,0],[2,"value",13,0]],0,0));$lazy(C,"CustomPaymentMethodsAction",()=>$M("proto.SyncActionValue.CustomPaymentMethodsAction",[[1,"customPaymentMethods",16,1,"proto.SyncActionValue.CustomPaymentMethod"]],0,0));$lazy(C,"CustomerDataAction",()=>$M("proto.SyncActionValue.CustomerDataAction",[[1,"chatJid",13,4],[2,"contactType",2,4],[3,"email",13,4],[4,"altPhoneNumbers",13,4],[5,"birthday",5,4],[6,"address",13,4],[7,"acquisitionSource",2,4],[8,"leadStage",2,4],[9,"lastOrder",5,4],[10,"createdAt",5,4],[11,"modifiedAt",5,4]],0,0));$lazy(C,"DeleteChatAction",()=>$M("proto.SyncActionValue.DeleteChatAction",[[1,"messageRange",16,4,"proto.SyncActionValue.SyncActionMessageRange"]],0,0));$lazy(C,"DeleteIndividualCallLogAction",()=>$M("proto.SyncActionValue.DeleteIndividualCallLogAction",[[1,"peerJid",13,4],[2,"isIncoming",12,4]],0,0));$lazy(C,"DeleteMessageForMeAction",()=>$M("proto.SyncActionValue.DeleteMessageForMeAction",[[1,"deleteMedia",12,4],[2,"messageTimestamp",5,4]],0,0));$lazy(C,"DetectedOutcomesStatusAction",()=>$M("proto.SyncActionValue.DetectedOutcomesStatusAction",[[1,"isEnabled",12,4]],0,0));$lazy(C,"ExternalWebBetaAction",()=>$M("proto.SyncActionValue.ExternalWebBetaAction",[[1,"isOptIn",12,4]],0,0));$lazy(C,"FavoritesAction",()=>$M("proto.SyncActionValue.FavoritesAction",[[1,"favorites",16,1,"proto.SyncActionValue.FavoritesAction.Favorite"]],0,C=>{$lazy(C,"Favorite",()=>$M("proto.SyncActionValue.FavoritesAction.Favorite",[[1,"id",13,4]],0,0));}));$lazy(C,"GroupHistoryToggleAction",()=>$M("proto.SyncActionValue.GroupHistoryToggleAction",[[1,"groupHistoryToggleMode",15,4,"proto.SyncActionValue.GroupHistoryToggleAction.GroupHistoryToggleMode"]],0,C=>{$lazy(C,"GroupHistoryToggleMode",()=>$E(["GROUP_HISTORY_TOGGLE_MODE_UNKNOWN",0,"GROUP_HISTORY_TOGGLE_MODE_ON",1,"GROUP_HISTORY_TOGGLE_MODE_OFF",2]));}));$lazy(C,"HatchCVMSecretAction",()=>$M("proto.SyncActionValue.HatchCVMSecretAction",[[1,"secret",14,4],[2,"generation",5,4]],0,0));$lazy(C,"InteractiveMessageAction",()=>$M("proto.SyncActionValue.InteractiveMessageAction",[[1,"type",15,0,"proto.SyncActionValue.InteractiveMessageAction.InteractiveMessageActionMode"],[2,"agmId",13,4]],0,C=>{$lazy(C,"InteractiveMessageActionMode",()=>$E(["DISABLE_CTA",1]));}));$lazy(C,"KeyExpiration",()=>$M("proto.SyncActionValue.KeyExpiration",[[1,"expiredKeyEpoch",2,4]],0,0));$lazy(C,"LabelAssociationAction",()=>$M("proto.SyncActionValue.LabelAssociationAction",[[1,"labeled",12,4],[2,"modelMetaData",13,4]],0,0));$lazy(C,"LabelEditAction",()=>$M("proto.SyncActionValue.LabelEditAction",[[1,"name",13,4],[2,"color",2,4],[3,"predefinedId",2,4],[4,"deleted",12,4],[5,"orderIndex",2,4],[6,"isActive",12,4],[7,"type",15,4,"proto.SyncActionValue.LabelEditAction.ListType"],[8,"isImmutable",12,4],[9,"muteEndTimeMs",5,4]],0,C=>{$lazy(C,"ListType",()=>$E(["NONE",0,"UNREAD",1,"GROUPS",2,"FAVORITES",3,"PREDEFINED",4,"CUSTOM",5,"COMMUNITY",6,"SERVER_ASSIGNED",7,"DRAFTED",8,"AI_HANDOFF",9,"CHANNELS",10,"AI_RESPONDING",11,"ARCHIVED",12,"LOCKED",13,"INVITES",14,"THIRD_PARTY",15,"LEAD",16,"MENTIONS_AND_REPLIES",17,"REQUESTS",18,"BUSINESS",19,"ONE_ON_ONE",20]));}));$lazy(C,"LabelReorderingAction",()=>$M("proto.SyncActionValue.LabelReorderingAction",[[1,"sortedLabelIds",2,3]],0,0));$lazy(C,"LabelScheduleAction",()=>$M("proto.SyncActionValue.LabelScheduleAction",[[1,"notificationScheduleEnabled",12,4],[2,"windows",16,1,"proto.SyncActionValue.LabelScheduleAction.ScheduleWindow"],[3,"muteOutside",12,4],[4,"hideOutside",12,4],[5,"unmutedUntilMs",5,4],[6,"unhiddenUntilMs",5,4]],0,C=>{$lazy(C,"ScheduleWindow",()=>$M("proto.SyncActionValue.LabelScheduleAction.ScheduleWindow",[[1,"days",2,4],[2,"startMinutes",2,4],[3,"endMinutes",2,4]],0,0));}));$lazy(C,"LabelSublistAction",()=>$M("proto.SyncActionValue.LabelSublistAction",[[1,"subListId",2,4]],0,0));$lazy(C,"LidContactAction",()=>$M("proto.SyncActionValue.LidContactAction",[[1,"fullName",13,4],[2,"firstName",13,4],[3,"username",13,4],[4,"birthday",13,4],[5,"nonE2EeType",2,4]],0,0));$lazy(C,"LocaleSetting",()=>$M("proto.SyncActionValue.LocaleSetting",[[1,"locale",13,4]],0,0));$lazy(C,"LockChatAction",()=>$M("proto.SyncActionValue.LockChatAction",[[1,"locked",12,4]],0,0));$lazy(C,"MaibaAIFeaturesControlAction",()=>$M("proto.SyncActionValue.MaibaAIFeaturesControlAction",[[1,"aiFeatureStatus",15,4,"proto.SyncActionValue.MaibaAIFeaturesControlAction.MaibaAIFeatureStatus"],[2,"aiReplyMode",15,4,"proto.SyncActionValue.MaibaAIFeaturesControlAction.MaibaAIReplyMode"]],0,C=>{$lazy(C,"MaibaAIFeatureStatus",()=>$E(["ENABLED",0,"ENABLED_HAS_LEARNING",1,"DISABLED",2]));$lazy(C,"MaibaAIReplyMode",()=>$E(["MUTED",0,"AI_AGENT",1,"SUGGESTIONS",2]));}));$lazy(C,"MarkChatAsReadAction",()=>$M("proto.SyncActionValue.MarkChatAsReadAction",[[1,"read",12,4],[2,"messageRange",16,4,"proto.SyncActionValue.SyncActionMessageRange"]],0,0));$lazy(C,"MarketingMessageAction",()=>$M("proto.SyncActionValue.MarketingMessageAction",[[1,"name",13,4],[2,"message",13,4],[3,"type",15,4,"proto.SyncActionValue.MarketingMessageAction.MarketingMessagePrototypeType"],[4,"createdAt",5,4],[5,"lastSentAt",5,4],[6,"isDeleted",12,4],[7,"mediaId",13,4]],0,C=>{$lazy(C,"MarketingMessagePrototypeType",()=>$E(["PERSONALIZED",0]));}));$lazy(C,"MarketingMessageBroadcastAction",()=>$M("proto.SyncActionValue.MarketingMessageBroadcastAction",[[1,"repliedCount",2,4]],0,0));$lazy(C,"MerchantPaymentPartnerAction",()=>$M("proto.SyncActionValue.MerchantPaymentPartnerAction",[[1,"status",15,0,"proto.SyncActionValue.MerchantPaymentPartnerAction.Status"],[2,"country",13,0],[3,"gatewayName",13,4],[4,"credentialId",13,4]],0,C=>{$lazy(C,"Status",()=>$E(["ACTIVE",0,"INACTIVE",1]));}));$lazy(C,"MusicUserIdAction",()=>$M("proto.SyncActionValue.MusicUserIdAction",[[1,"musicUserId",13,4],[2,"musicUserIdMap",17,0,0,3341]],0,0));$lazy(C,"MuteAction",()=>$M("proto.SyncActionValue.MuteAction",[[1,"muted",12,4],[2,"muteEndTimestamp",5,4],[3,"autoMuted",12,4],[4,"muteEveryoneMentionEndTimestamp",5,4]],0,0));$lazy(C,"NctSaltSyncAction",()=>$M("proto.SyncActionValue.NctSaltSyncAction",[[1,"salt",14,4]],0,0));$lazy(C,"NewsletterSavedInterestsAction",()=>$M("proto.SyncActionValue.NewsletterSavedInterestsAction",[[1,"newsletterSavedInterests",13,4]],0,0));$lazy(C,"NoteEditAction",()=>$M("proto.SyncActionValue.NoteEditAction",[[1,"type",15,4,"proto.SyncActionValue.NoteEditAction.NoteType"],[2,"chatJid",13,4],[3,"createdAt",5,4],[4,"deleted",12,4],[5,"unstructuredContent",13,4]],0,C=>{$lazy(C,"NoteType",()=>$E(["UNSTRUCTURED",1,"STRUCTURED",2]));}));$lazy(C,"NotificationActivitySettingAction",()=>$M("proto.SyncActionValue.NotificationActivitySettingAction",[[1,"notificationActivitySetting",15,4,"proto.SyncActionValue.NotificationActivitySettingAction.NotificationActivitySetting"]],0,C=>{$lazy(C,"NotificationActivitySetting",()=>$E(["DEFAULT_ALL_MESSAGES",0,"ALL_MESSAGES",1,"HIGHLIGHTS",2,"DEFAULT_HIGHLIGHTS",3]));}));$lazy(C,"NuxAction",()=>$M("proto.SyncActionValue.NuxAction",[[1,"acknowledged",12,4]],0,0));$lazy(C,"OutContactAction",()=>$M("proto.SyncActionValue.OutContactAction",[[1,"fullName",13,4],[2,"firstName",13,4]],0,0));$lazy(C,"PaymentInfoAction",()=>$M("proto.SyncActionValue.PaymentInfoAction",[[1,"cpi",13,4]],0,0));$lazy(C,"PaymentTosAction",()=>$M("proto.SyncActionValue.PaymentTosAction",[[1,"paymentNotice",15,0,"proto.SyncActionValue.PaymentTosAction.PaymentNotice"],[2,"accepted",12,0]],0,C=>{$lazy(C,"PaymentNotice",()=>$E(["BR_PAY_PRIVACY_POLICY",0]));}));$lazy(C,"PinAction",()=>$M("proto.SyncActionValue.PinAction",[[1,"pinned",12,4]],0,0));$lazy(C,"PnForLidChatAction",()=>$M("proto.SyncActionValue.PnForLidChatAction",[[1,"pnJid",13,4]],0,0));$lazy(C,"PrimaryFeature",()=>$M("proto.SyncActionValue.PrimaryFeature",[[1,"flags",13,1]],0,0));$lazy(C,"PrimaryVersionAction",()=>$M("proto.SyncActionValue.PrimaryVersionAction",[[1,"version",13,4]],0,0));$lazy(C,"PrivacySettingChannelsPersonalisedRecommendationAction",()=>$M("proto.SyncActionValue.PrivacySettingChannelsPersonalisedRecommendationAction",[[1,"isUserOptedOut",12,4]],0,0));$lazy(C,"PrivacySettingDisableLinkPreviewsAction",()=>$M("proto.SyncActionValue.PrivacySettingDisableLinkPreviewsAction",[[1,"isPreviewsDisabled",12,4]],0,0));$lazy(C,"PrivacySettingRelayAllCalls",()=>$M("proto.SyncActionValue.PrivacySettingRelayAllCalls",[[1,"isEnabled",12,4]],0,0));$lazy(C,"PrivateProcessingSettingAction",()=>$M("proto.SyncActionValue.PrivateProcessingSettingAction",[[1,"privateProcessingStatus",15,4,"proto.SyncActionValue.PrivateProcessingSettingAction.PrivateProcessingStatus"]],0,C=>{$lazy(C,"PrivateProcessingStatus",()=>$E(["UNDEFINED",0,"ENABLED",1,"DISABLED",2]));}));$lazy(C,"PushNameSetting",()=>$M("proto.SyncActionValue.PushNameSetting",[[1,"name",13,4]],0,0));$lazy(C,"QuickReplyAction",()=>$M("proto.SyncActionValue.QuickReplyAction",[[1,"shortcut",13,4],[2,"message",13,4],[3,"keywords",13,1],[4,"count",2,4],[5,"deleted",12,4],[6,"associatedLabelIds",13,1]],0,0));$lazy(C,"RecentEmojiWeightsAction",()=>$M("proto.SyncActionValue.RecentEmojiWeightsAction",[[1,"weights",16,1,"proto.RecentEmojiWeight"]],0,0));$lazy(C,"RemoveRecentStickerAction",()=>$M("proto.SyncActionValue.RemoveRecentStickerAction",[[1,"lastStickerSentTs",5,4]],0,0));$lazy(C,"SettingsSyncAction",()=>$M("proto.SyncActionValue.SettingsSyncAction",[[1,"startAtLogin",12,4],[2,"minimizeToTray",12,4],[3,"language",13,4],[4,"replaceTextWithEmoji",12,4],[5,"bannerNotificationDisplayMode",15,4,"proto.SyncActionValue.SettingsSyncAction.DisplayMode"],[6,"unreadCounterBadgeDisplayMode",15,4,"proto.SyncActionValue.SettingsSyncAction.DisplayMode"],[7,"isMessagesNotificationEnabled",12,4],[8,"isCallsNotificationEnabled",12,4],[9,"isReactionsNotificationEnabled",12,4],[10,"isStatusReactionsNotificationEnabled",12,4],[11,"isTextPreviewForNotificationEnabled",12,4],[12,"defaultNotificationToneId",2,4],[13,"groupDefaultNotificationToneId",2,4],[14,"appTheme",2,4],[15,"wallpaperId",2,4],[16,"isDoodleWallpaperEnabled",12,4],[17,"fontSize",2,4],[18,"isPhotosAutodownloadEnabled",12,4],[19,"isAudiosAutodownloadEnabled",12,4],[20,"isVideosAutodownloadEnabled",12,4],[21,"isDocumentsAutodownloadEnabled",12,4],[22,"disableLinkPreviews",12,4],[23,"notificationToneId",2,4],[24,"mediaUploadQuality",15,4,"proto.SyncActionValue.SettingsSyncAction.MediaQualitySetting"],[25,"isSpellCheckEnabled",12,4],[26,"isEnterToSendEnabled",12,4],[27,"isGroupMessageNotificationEnabled",12,4],[28,"isGroupReactionsNotificationEnabled",12,4],[29,"isStatusNotificationEnabled",12,4],[30,"statusNotificationToneId",2,4],[31,"shouldPlaySoundForCallNotification",12,4],[32,"chatThemeId",13,4],[33,"colorSchemeId",13,4],[34,"stockWallpaperImageId",13,4],[35,"mediaAutoDownloadQuality",15,4,"proto.SyncActionValue.SettingsSyncAction.MediaAutoDownloadQualitySetting"]],0,C=>{$lazy(C,"DisplayMode",()=>$E(["DISPLAY_MODE_UNKNOWN",0,"ALWAYS",1,"NEVER",2,"ONLY_WHEN_APP_IS_OPEN",3]));$lazy(C,"MediaAutoDownloadQualitySetting",()=>$E(["MEDIA_AUTO_DOWNLOAD_QUALITY_UNKNOWN",0,"MEDIA_AUTO_DOWNLOAD_QUALITY_STANDARD",1,"MEDIA_AUTO_DOWNLOAD_QUALITY_HD",2,"MEDIA_AUTO_DOWNLOAD_QUALITY_AUTO",3]));$lazy(C,"MediaQualitySetting",()=>$E(["MEDIA_QUALITY_UNKNOWN",0,"STANDARD",1,"HD",2]));$lazy(C,"SettingKey",()=>$E(["SETTING_KEY_UNKNOWN",0,"START_AT_LOGIN",1,"MINIMIZE_TO_TRAY",2,"LANGUAGE",3,"REPLACE_TEXT_WITH_EMOJI",4,"BANNER_NOTIFICATION_DISPLAY_MODE",5,"UNREAD_COUNTER_BADGE_DISPLAY_MODE",6,"IS_MESSAGES_NOTIFICATION_ENABLED",7,"IS_CALLS_NOTIFICATION_ENABLED",8,"IS_REACTIONS_NOTIFICATION_ENABLED",9,"IS_STATUS_REACTIONS_NOTIFICATION_ENABLED",10,"IS_TEXT_PREVIEW_FOR_NOTIFICATION_ENABLED",11,"DEFAULT_NOTIFICATION_TONE_ID",12,"GROUP_DEFAULT_NOTIFICATION_TONE_ID",13,"APP_THEME",14,"WALLPAPER_ID",15,"IS_DOODLE_WALLPAPER_ENABLED",16,"FONT_SIZE",17,"IS_PHOTOS_AUTODOWNLOAD_ENABLED",18,"IS_AUDIOS_AUTODOWNLOAD_ENABLED",19,"IS_VIDEOS_AUTODOWNLOAD_ENABLED",20,"IS_DOCUMENTS_AUTODOWNLOAD_ENABLED",21,"DISABLE_LINK_PREVIEWS",22,"NOTIFICATION_TONE_ID",23,"MEDIA_UPLOAD_QUALITY",24,"IS_SPELL_CHECK_ENABLED",25,"IS_ENTER_TO_SEND_ENABLED",26,"IS_GROUP_MESSAGE_NOTIFICATION_ENABLED",27,"IS_GROUP_REACTIONS_NOTIFICATION_ENABLED",28,"IS_STATUS_NOTIFICATION_ENABLED",29,"STATUS_NOTIFICATION_TONE_ID",30,"SHOULD_PLAY_SOUND_FOR_CALL_NOTIFICATION",31,"CHAT_THEME_ID",32,"COLOR_SCHEME_ID",33,"STOCK_WALLPAPER_IMAGE_ID",34,"MEDIA_AUTO_DOWNLOAD_QUALITY",35]));$lazy(C,"SettingPlatform",()=>$E(["PLATFORM_UNKNOWN",0,"WEB",1,"HYBRID",2,"WINDOWS",3,"MAC",4]));}));$lazy(C,"SharedDeviceAllowlistAction",()=>$M("proto.SyncActionValue.SharedDeviceAllowlistAction",[[1,"allowed",12,4]],0,0));$lazy(C,"SharedDeviceSecretAction",()=>$M("proto.SyncActionValue.SharedDeviceSecretAction",[[1,"secret",14,4],[2,"ttlMs",5,4]],0,0));$lazy(C,"StarAction",()=>$M("proto.SyncActionValue.StarAction",[[1,"starred",12,4]],0,0));$lazy(C,"StatusPostOptInNotificationPreferencesAction",()=>$M("proto.SyncActionValue.StatusPostOptInNotificationPreferencesAction",[[1,"enabled",12,4]],0,0));$lazy(C,"StatusPrivacyAction",()=>$M("proto.SyncActionValue.StatusPrivacyAction",[[1,"mode",15,4,"proto.SyncActionValue.StatusPrivacyAction.StatusDistributionMode"],[2,"userJid",13,1],[3,"shareToFb",12,4],[4,"shareToIg",12,4],[5,"customLists",16,1,"proto.SyncActionValue.StatusPrivacyAction.CustomList"],[6,"modes",15,3,"proto.SyncActionValue.StatusPrivacyAction.StatusDistributionMode"]],0,C=>{$lazy(C,"CustomList",()=>$M("proto.SyncActionValue.StatusPrivacyAction.CustomList",[[1,"listId",13,4],[2,"name",13,4],[3,"emoji",13,4],[4,"isSelected",12,4],[5,"userJid",13,1]],0,0));$lazy(C,"StatusDistributionMode",()=>$E(["ALLOW_LIST",0,"DENY_LIST",1,"CONTACTS",2,"CLOSE_FRIENDS",3,"CUSTOM_LIST",4]));}));$lazy(C,"StickerAction",()=>$M("proto.SyncActionValue.StickerAction",[[1,"url",13,4],[2,"fileEncSha256",14,4],[3,"mediaKey",14,4],[4,"mimetype",13,4],[5,"height",3,4],[6,"width",3,4],[7,"directPath",13,4],[8,"fileLength",6,4],[9,"isFavorite",12,4],[10,"deviceIdHint",3,4],[11,"isLottie",12,4],[12,"imageHash",13,4],[13,"isAvatarSticker",12,4],[14,"audio",16,4,"proto.StickerAudio"]],0,0));$lazy(C,"SubscriptionAction",()=>$M("proto.SyncActionValue.SubscriptionAction",[[1,"isDeactivated",12,4],[2,"isAutoRenewing",12,4],[3,"expirationDate",5,4]],0,0));$lazy(C,"SubscriptionsSyncV2Action",()=>$M("proto.SyncActionValue.SubscriptionsSyncV2Action",[[1,"subscriptions",16,1,"proto.SyncActionValue.SubscriptionsSyncV2Action.SubscriptionInfo"],[2,"paidFeature",16,1,"proto.SyncActionValue.SubscriptionsSyncV2Action.PaidFeature"]],0,C=>{$lazy(C,"PaidFeature",()=>$M("proto.SyncActionValue.SubscriptionsSyncV2Action.PaidFeature",[[1,"name",13,4],[2,"enabled",12,4],[3,"limit",2,4],[4,"expirationTime",5,4]],0,0));$lazy(C,"SubscriptionInfo",()=>$M("proto.SyncActionValue.SubscriptionsSyncV2Action.SubscriptionInfo",[[1,"id",13,4],[2,"tier",2,4],[3,"status",13,4],[4,"startTime",5,4],[5,"endTime",5,4],[6,"isPlatformChanged",12,4],[7,"source",13,4],[8,"creationTime",5,4]],0,0));}));$lazy(C,"SyncActionMessage",()=>$M("proto.SyncActionValue.SyncActionMessage",[[1,"key",16,4,"proto.MessageKey"],[2,"timestamp",5,4]],0,0));$lazy(C,"SyncActionMessageRange",()=>$M("proto.SyncActionValue.SyncActionMessageRange",[[1,"lastMessageTimestamp",5,4],[2,"lastSystemMessageTimestamp",5,4],[3,"messages",16,1,"proto.SyncActionValue.SyncActionMessage"]],0,0));$lazy(C,"TeeClusterAssignmentAction",()=>$M("proto.SyncActionValue.TeeClusterAssignmentAction",[[1,"clusterId",14,4],[2,"membershipPublicKey",14,4],[3,"tier",13,4]],0,0));$lazy(C,"ThreadPinAction",()=>$M("proto.SyncActionValue.ThreadPinAction",[[1,"pinned",12,4]],0,0));$lazy(C,"TimeFormatAction",()=>$M("proto.SyncActionValue.TimeFormatAction",[[1,"isTwentyFourHourFormatEnabled",12,4]],0,0));$lazy(C,"UGCBot",()=>$M("proto.SyncActionValue.UGCBot",[[1,"definition",14,4]],0,0));$lazy(C,"UnarchiveChatsSetting",()=>$M("proto.SyncActionValue.UnarchiveChatsSetting",[[1,"unarchiveChats",12,4],[2,"unarchiveChannels",12,4]],0,0));$lazy(C,"UserStatusMuteAction",()=>$M("proto.SyncActionValue.UserStatusMuteAction",[[1,"muted",12,4]],0,0));$lazy(C,"UsernameChatStartModeAction",()=>$M("proto.SyncActionValue.UsernameChatStartModeAction",[[1,"chatStartMode",15,4,"proto.SyncActionValue.UsernameChatStartModeAction.ChatStartMode"]],0,C=>{$lazy(C,"ChatStartMode",()=>$E(["LID",1,"PN",2]));}));$lazy(C,"WASARootSecretAction",()=>$M("proto.SyncActionValue.WASARootSecretAction",[[1,"secrets",16,1,"proto.SyncActionValue.WASARootSecretAction.RootSecretEntry"]],0,C=>{$lazy(C,"RootSecretEntry",()=>$M("proto.SyncActionValue.WASARootSecretAction.RootSecretEntry",[[1,"id",13,4],[2,"rootSecret",14,4],[3,"epoch",5,4],[4,"status",15,4,"proto.SyncActionValue.WASARootSecretAction.RootSecretEntry.Status"]],0,C=>{$lazy(C,"Status",()=>$E(["INACTIVE",0,"ACTIVE",1]));}));}));$lazy(C,"WaffleAccountLinkStateAction",()=>$M("proto.SyncActionValue.WaffleAccountLinkStateAction",[[2,"linkState",15,4,"proto.SyncActionValue.WaffleAccountLinkStateAction.AccountLinkState"]],0,C=>{$lazy(C,"AccountLinkState",()=>$E(["ACTIVE",0,"PAUSED",1,"UNLINKED",2]));}));$lazy(C,"WamoUserIdentifierAction",()=>$M("proto.SyncActionValue.WamoUserIdentifierAction",[[1,"identifier",13,4]],0,0));}));
$lazy(proto,"SyncdIndex",()=>$M("proto.SyncdIndex",[[1,"blob",14,4]],0,0));
$lazy(proto,"SyncdMutation",()=>$M("proto.SyncdMutation",[[1,"operation",15,4,"proto.SyncdMutation.SyncdOperation"],[2,"record",16,4,"proto.SyncdRecord"]],0,C=>{$lazy(C,"SyncdOperation",()=>$E(["SET",0,"REMOVE",1]));}));
$lazy(proto,"SyncdMutations",()=>$M("proto.SyncdMutations",[[1,"mutations",16,1,"proto.SyncdMutation"]],0,0));
$lazy(proto,"SyncdPatch",()=>$M("proto.SyncdPatch",[[1,"version",16,4,"proto.SyncdVersion"],[2,"mutations",16,1,"proto.SyncdMutation"],[3,"externalMutations",16,4,"proto.ExternalBlobReference"],[4,"snapshotMac",14,4],[5,"patchMac",14,4],[6,"keyId",16,4,"proto.KeyId"],[7,"exitCode",16,4,"proto.ExitCode"],[8,"deviceIndex",3,4],[9,"clientDebugData",14,4]],0,0));
$lazy(proto,"SyncdRecord",()=>$M("proto.SyncdRecord",[[1,"index",16,4,"proto.SyncdIndex"],[2,"value",16,4,"proto.SyncdValue"],[3,"keyId",16,4,"proto.KeyId"]],0,0));
$lazy(proto,"SyncdSnapshot",()=>$M("proto.SyncdSnapshot",[[1,"version",16,4,"proto.SyncdVersion"],[2,"records",16,1,"proto.SyncdRecord"],[3,"mac",14,4],[4,"keyId",16,4,"proto.KeyId"]],0,0));
$lazy(proto,"SyncdValue",()=>$M("proto.SyncdValue",[[1,"blob",14,4]],0,0));
$lazy(proto,"SyncdVersion",()=>$M("proto.SyncdVersion",[[1,"version",6,4]],0,0));
$lazy(proto,"TapLinkAction",()=>$M("proto.TapLinkAction",[[1,"title",13,4],[2,"tapUrl",13,4]],0,0));
$lazy(proto,"TemplateButton",()=>$M("proto.TemplateButton",[[1,"quickReplyButton",16,0,"proto.TemplateButton.QuickReplyButton"],[2,"urlButton",16,0,"proto.TemplateButton.URLButton"],[3,"callButton",16,0,"proto.TemplateButton.CallButton"],[4,"index",3,4]],["button",["quickReplyButton","urlButton","callButton"]],C=>{$lazy(C,"CallButton",()=>$M("proto.TemplateButton.CallButton",[[1,"displayText",16,4,"proto.Message.HighlyStructuredMessage"],[2,"phoneNumber",16,4,"proto.Message.HighlyStructuredMessage"]],0,0));$lazy(C,"QuickReplyButton",()=>$M("proto.TemplateButton.QuickReplyButton",[[1,"displayText",16,4,"proto.Message.HighlyStructuredMessage"],[2,"id",13,4]],0,0));$lazy(C,"URLButton",()=>$M("proto.TemplateButton.URLButton",[[1,"displayText",16,4,"proto.Message.HighlyStructuredMessage"],[2,"url",16,4,"proto.Message.HighlyStructuredMessage"]],0,0));}));
$lazy(proto,"ThreadID",()=>$M("proto.ThreadID",[[1,"threadType",15,4,"proto.ThreadID.ThreadType"],[2,"threadKey",16,4,"proto.MessageKey"]],0,C=>{$lazy(C,"ThreadType",()=>$E(["UNKNOWN",0,"VIEW_REPLIES",1,"AI_THREAD",2]));}));
$lazy(proto,"UrlTrackingMap",()=>$M("proto.UrlTrackingMap",[[1,"urlTrackingMapElements",16,1,"proto.UrlTrackingMap.UrlTrackingMapElement"]],0,C=>{$lazy(C,"UrlTrackingMapElement",()=>$M("proto.UrlTrackingMap.UrlTrackingMapElement",[[1,"originalUrl",13,4],[2,"unconsentedUsersUrl",13,4],[3,"consentedUsersUrl",13,4],[4,"cardIndex",3,4]],0,0));}));
$lazy(proto,"UserPassword",()=>$M("proto.UserPassword",[[1,"encoding",15,4,"proto.UserPassword.Encoding"],[2,"transformer",15,4,"proto.UserPassword.Transformer"],[3,"transformerArg",16,1,"proto.UserPassword.TransformerArg"],[4,"transformedData",14,4]],0,C=>{$lazy(C,"Encoding",()=>$E(["UTF8",0,"UTF8_BROKEN",1]));$lazy(C,"Transformer",()=>$E(["NONE",0,"PBKDF2_HMAC_SHA512",1,"PBKDF2_HMAC_SHA384",2]));$lazy(C,"TransformerArg",()=>$M("proto.UserPassword.TransformerArg",[[1,"key",13,4],[2,"value",16,4,"proto.UserPassword.TransformerArg.Value"]],0,C=>{$lazy(C,"Value",()=>$M("proto.UserPassword.TransformerArg.Value",[[1,"asBlob",14,0],[2,"asUnsignedInteger",3,0]],["value",["asBlob","asUnsignedInteger"]],0));}));}));
$lazy(proto,"UserReceipt",()=>$M("proto.UserReceipt",[[1,"userJid",13,0],[2,"receiptTimestamp",5,4],[3,"readTimestamp",5,4],[4,"playedTimestamp",5,4],[5,"pendingDeviceJid",13,1],[6,"deliveredDeviceJid",13,1]],0,0));
$lazy(proto,"VerifiedNameCertificate",()=>$M("proto.VerifiedNameCertificate",[[1,"details",14,4],[2,"signature",14,4],[3,"serverSignature",14,4]],0,C=>{$lazy(C,"Details",()=>$M("proto.VerifiedNameCertificate.Details",[[1,"serial",6,4],[2,"issuer",13,4],[4,"verifiedName",13,4],[8,"localizedNames",16,1,"proto.LocalizedName"],[10,"issueTime",6,4]],0,0));}));
$lazy(proto,"WallpaperSettings",()=>$M("proto.WallpaperSettings",[[1,"filename",13,4],[2,"opacity",3,4],[3,"isGenAi",12,4]],0,0));
$lazy(proto,"WasaPairingConfirm",()=>$M("proto.WasaPairingConfirm",[[1,"pairingSuite",15,4,"proto.WasaPairingSuite"],[2,"pairingRoutingToken",13,4],[3,"offerDigest",14,4],[4,"confirmTag",14,4]],0,0));
$lazy(proto,"WasaPairingOffer",()=>$M("proto.WasaPairingOffer",[[1,"version",3,4],[2,"pairingRoutingToken",13,4],[3,"suites",16,1,"proto.WasaPairingSuiteOffer"]],0,0));
$lazy(proto,"WasaPairingSuite",()=>$E(["WASA_PAIRING_SUITE_UNSPECIFIED",0,"WASA_PAIRING_SUITE_X25519",1,"WASA_PAIRING_SUITE_P384",2,"WASA_PAIRING_SUITE_MLKEM_768",3,"WASA_PAIRING_SUITE_MLKEM_1024",4,"WASA_PAIRING_SUITE_XWING_MLKEM768_X25519",5,"WASA_PAIRING_SUITE_MLKEM1024_P384",6,"WASA_PAIRING_SUITE_MLKEM768_P384",7,"WASA_PAIRING_SUITE_MLKEM1024_X25519",8]));
$lazy(proto,"WasaPairingSuiteOffer",()=>$M("proto.WasaPairingSuiteOffer",[[1,"suite",15,4,"proto.WasaPairingSuite"],[2,"classicalPublicKey",14,4],[3,"pqPublicKey",14,4],[4,"pqKeyHash",14,4]],0,0));
$lazy(proto,"WebFeatures",()=>$M("proto.WebFeatures",[[1,"labelsDisplay",15,4,"proto.WebFeatures.Flag"],[2,"voipIndividualOutgoing",15,4,"proto.WebFeatures.Flag"],[3,"groupsV3",15,4,"proto.WebFeatures.Flag"],[4,"groupsV3Create",15,4,"proto.WebFeatures.Flag"],[5,"changeNumberV2",15,4,"proto.WebFeatures.Flag"],[6,"queryStatusV3Thumbnail",15,4,"proto.WebFeatures.Flag"],[7,"liveLocations",15,4,"proto.WebFeatures.Flag"],[8,"queryVname",15,4,"proto.WebFeatures.Flag"],[9,"voipIndividualIncoming",15,4,"proto.WebFeatures.Flag"],[10,"quickRepliesQuery",15,4,"proto.WebFeatures.Flag"],[11,"payments",15,4,"proto.WebFeatures.Flag"],[12,"stickerPackQuery",15,4,"proto.WebFeatures.Flag"],[13,"liveLocationsFinal",15,4,"proto.WebFeatures.Flag"],[14,"labelsEdit",15,4,"proto.WebFeatures.Flag"],[15,"mediaUpload",15,4,"proto.WebFeatures.Flag"],[18,"mediaUploadRichQuickReplies",15,4,"proto.WebFeatures.Flag"],[19,"vnameV2",15,4,"proto.WebFeatures.Flag"],[20,"videoPlaybackUrl",15,4,"proto.WebFeatures.Flag"],[21,"statusRanking",15,4,"proto.WebFeatures.Flag"],[22,"voipIndividualVideo",15,4,"proto.WebFeatures.Flag"],[23,"thirdPartyStickers",15,4,"proto.WebFeatures.Flag"],[24,"frequentlyForwardedSetting",15,4,"proto.WebFeatures.Flag"],[25,"groupsV4JoinPermission",15,4,"proto.WebFeatures.Flag"],[26,"recentStickers",15,4,"proto.WebFeatures.Flag"],[27,"catalog",15,4,"proto.WebFeatures.Flag"],[28,"starredStickers",15,4,"proto.WebFeatures.Flag"],[29,"voipGroupCall",15,4,"proto.WebFeatures.Flag"],[30,"templateMessage",15,4,"proto.WebFeatures.Flag"],[31,"templateMessageInteractivity",15,4,"proto.WebFeatures.Flag"],[32,"ephemeralMessages",15,4,"proto.WebFeatures.Flag"],[33,"e2ENotificationSync",15,4,"proto.WebFeatures.Flag"],[34,"recentStickersV2",15,4,"proto.WebFeatures.Flag"],[36,"recentStickersV3",15,4,"proto.WebFeatures.Flag"],[37,"userNotice",15,4,"proto.WebFeatures.Flag"],[39,"support",15,4,"proto.WebFeatures.Flag"],[40,"groupUiiCleanup",15,4,"proto.WebFeatures.Flag"],[41,"groupDogfoodingInternalOnly",15,4,"proto.WebFeatures.Flag"],[42,"settingsSync",15,4,"proto.WebFeatures.Flag"],[43,"archiveV2",15,4,"proto.WebFeatures.Flag"],[44,"ephemeralAllowGroupMembers",15,4,"proto.WebFeatures.Flag"],[45,"ephemeral24HDuration",15,4,"proto.WebFeatures.Flag"],[46,"mdForceUpgrade",15,4,"proto.WebFeatures.Flag"],[47,"disappearingMode",15,4,"proto.WebFeatures.Flag"],[48,"externalMdOptInAvailable",15,4,"proto.WebFeatures.Flag"],[49,"noDeleteMessageTimeLimit",15,4,"proto.WebFeatures.Flag"]],0,C=>{$lazy(C,"Flag",()=>$E(["NOT_STARTED",0,"FORCE_UPGRADE",1,"DEVELOPMENT",2,"PRODUCTION",3]));}));
$lazy(proto,"WebLinkRenderConfig",()=>$E(["WEBVIEW",0,"SYSTEM",1]));
$lazy(proto,"WebMessageInfo",()=>$M("proto.WebMessageInfo",[[1,"key",16,0,"proto.MessageKey"],[2,"message",16,4,"proto.Message"],[3,"messageTimestamp",6,4],[4,"status",15,4,"proto.WebMessageInfo.Status"],[5,"participant",13,4],[6,"messageC2STimestamp",6,4],[16,"ignore",12,4],[17,"starred",12,4],[18,"broadcast",12,4],[19,"pushName",13,4],[20,"mediaCiphertextSha256",14,4],[21,"multicast",12,4],[22,"urlText",12,4],[23,"urlNumber",12,4],[24,"messageStubType",15,4,"proto.WebMessageInfo.StubType"],[25,"clearMedia",12,4],[26,"messageStubParameters",13,1],[27,"duration",3,4],[28,"labels",13,1],[29,"paymentInfo",16,4,"proto.PaymentInfo"],[30,"finalLiveLocation",16,4,"proto.Message.LiveLocationMessage"],[31,"quotedPaymentInfo",16,4,"proto.PaymentInfo"],[32,"ephemeralStartTimestamp",6,4],[33,"ephemeralDuration",3,4],[34,"ephemeralOffToOn",12,4],[35,"ephemeralOutOfSync",12,4],[36,"bizPrivacyStatus",15,4,"proto.WebMessageInfo.BizPrivacyStatus"],[37,"verifiedBizName",13,4],[38,"mediaData",16,4,"proto.MediaData"],[39,"photoChange",16,4,"proto.PhotoChange"],[40,"userReceipt",16,1,"proto.UserReceipt"],[41,"reactions",16,1,"proto.Reaction"],[42,"quotedStickerData",16,4,"proto.MediaData"],[43,"futureproofData",14,4],[44,"statusPsa",16,4,"proto.StatusPSA"],[45,"pollUpdates",16,1,"proto.PollUpdate"],[46,"pollAdditionalMetadata",16,4,"proto.PollAdditionalMetadata"],[47,"agentId",13,4],[48,"statusAlreadyViewed",12,4],[49,"messageSecret",14,4],[50,"keepInChat",16,4,"proto.KeepInChat"],[51,"originalSelfAuthorUserJidString",13,4],[52,"revokeMessageTimestamp",6,4],[54,"pinInChat",16,4,"proto.PinInChat"],[55,"premiumMessageInfo",16,4,"proto.PremiumMessageInfo"],[56,"is1PBizBotMessage",12,4],[57,"isGroupHistoryMessage",12,4],[58,"botMessageInvokerJid",13,4],[59,"commentMetadata",16,4,"proto.CommentMetadata"],[61,"eventResponses",16,1,"proto.EventResponse"],[62,"reportingTokenInfo",16,4,"proto.ReportingTokenInfo"],[63,"newsletterServerId",6,4],[64,"eventAdditionalMetadata",16,4,"proto.EventAdditionalMetadata"],[65,"isMentionedInStatus",12,4],[66,"statusMentions",13,1],[67,"targetMessageId",16,4,"proto.MessageKey"],[68,"messageAddOns",16,1,"proto.MessageAddOn"],[69,"statusMentionMessageInfo",16,4,"proto.StatusMentionMessage"],[70,"isSupportAiMessage",12,4],[71,"statusMentionSources",13,1],[72,"supportAiCitations",16,1,"proto.Citation"],[73,"botTargetId",13,4],[74,"groupHistoryIndividualMessageInfo",16,4,"proto.GroupHistoryIndividualMessageInfo"],[75,"groupHistoryBundleInfo",16,4,"proto.GroupHistoryBundleInfo"],[76,"interactiveMessageAdditionalMetadata",16,4,"proto.InteractiveMessageAdditionalMetadata"],[77,"quarantinedMessage",16,4,"proto.QuarantinedMessage"],[78,"nonJidMentions",3,4],[79,"hsmTag",13,4],[80,"ephemeralExpirationTimestamp",6,4],[81,"scheduledMessageMetadata",16,4,"proto.ScheduledMessageMetadata"],[82,"decisionId",13,4],[83,"decisionSources",13,1],[84,"eventInviteAdditionalMetadata",16,4,"proto.EventInviteAdditionalMetadata"],[85,"groupHistoryLastCountedMessageTimestamp",6,4]],0,C=>{$lazy(C,"BizPrivacyStatus",()=>$E(["E2EE",0,"FB",2,"BSP",1,"BSP_AND_FB",3]));$lazy(C,"Status",()=>$E(["ERROR",0,"PENDING",1,"SERVER_ACK",2,"DELIVERY_ACK",3,"READ",4,"PLAYED",5]));$lazy(C,"StubType",()=>$E(["UNKNOWN",0,"REVOKE",1,"CIPHERTEXT",2,"FUTUREPROOF",3,"NON_VERIFIED_TRANSITION",4,"UNVERIFIED_TRANSITION",5,"VERIFIED_TRANSITION",6,"VERIFIED_LOW_UNKNOWN",7,"VERIFIED_HIGH",8,"VERIFIED_INITIAL_UNKNOWN",9,"VERIFIED_INITIAL_LOW",10,"VERIFIED_INITIAL_HIGH",11,"VERIFIED_TRANSITION_ANY_TO_NONE",12,"VERIFIED_TRANSITION_ANY_TO_HIGH",13,"VERIFIED_TRANSITION_HIGH_TO_LOW",14,"VERIFIED_TRANSITION_HIGH_TO_UNKNOWN",15,"VERIFIED_TRANSITION_UNKNOWN_TO_LOW",16,"VERIFIED_TRANSITION_LOW_TO_UNKNOWN",17,"VERIFIED_TRANSITION_NONE_TO_LOW",18,"VERIFIED_TRANSITION_NONE_TO_UNKNOWN",19,"GROUP_CREATE",20,"GROUP_CHANGE_SUBJECT",21,"GROUP_CHANGE_ICON",22,"GROUP_CHANGE_INVITE_LINK",23,"GROUP_CHANGE_DESCRIPTION",24,"GROUP_CHANGE_RESTRICT",25,"GROUP_CHANGE_ANNOUNCE",26,"GROUP_PARTICIPANT_ADD",27,"GROUP_PARTICIPANT_REMOVE",28,"GROUP_PARTICIPANT_PROMOTE",29,"GROUP_PARTICIPANT_DEMOTE",30,"GROUP_PARTICIPANT_INVITE",31,"GROUP_PARTICIPANT_LEAVE",32,"GROUP_PARTICIPANT_CHANGE_NUMBER",33,"BROADCAST_CREATE",34,"BROADCAST_ADD",35,"BROADCAST_REMOVE",36,"GENERIC_NOTIFICATION",37,"E2E_IDENTITY_CHANGED",38,"E2E_ENCRYPTED",39,"CALL_MISSED_VOICE",40,"CALL_MISSED_VIDEO",41,"INDIVIDUAL_CHANGE_NUMBER",42,"GROUP_DELETE",43,"GROUP_ANNOUNCE_MODE_MESSAGE_BOUNCE",44,"CALL_MISSED_GROUP_VOICE",45,"CALL_MISSED_GROUP_VIDEO",46,"PAYMENT_CIPHERTEXT",47,"PAYMENT_FUTUREPROOF",48,"PAYMENT_TRANSACTION_STATUS_UPDATE_FAILED",49,"PAYMENT_TRANSACTION_STATUS_UPDATE_REFUNDED",50,"PAYMENT_TRANSACTION_STATUS_UPDATE_REFUND_FAILED",51,"PAYMENT_TRANSACTION_STATUS_RECEIVER_PENDING_SETUP",52,"PAYMENT_TRANSACTION_STATUS_RECEIVER_SUCCESS_AFTER_HICCUP",53,"PAYMENT_ACTION_ACCOUNT_SETUP_REMINDER",54,"PAYMENT_ACTION_SEND_PAYMENT_REMINDER",55,"PAYMENT_ACTION_SEND_PAYMENT_INVITATION",56,"PAYMENT_ACTION_REQUEST_DECLINED",57,"PAYMENT_ACTION_REQUEST_EXPIRED",58,"PAYMENT_ACTION_REQUEST_CANCELLED",59,"BIZ_VERIFIED_TRANSITION_TOP_TO_BOTTOM",60,"BIZ_VERIFIED_TRANSITION_BOTTOM_TO_TOP",61,"BIZ_INTRO_TOP",62,"BIZ_INTRO_BOTTOM",63,"BIZ_NAME_CHANGE",64,"BIZ_MOVE_TO_CONSUMER_APP",65,"BIZ_TWO_TIER_MIGRATION_TOP",66,"BIZ_TWO_TIER_MIGRATION_BOTTOM",67,"OVERSIZED",68,"GROUP_CHANGE_NO_FREQUENTLY_FORWARDED",69,"GROUP_V4_ADD_INVITE_SENT",70,"GROUP_PARTICIPANT_ADD_REQUEST_JOIN",71,"CHANGE_EPHEMERAL_SETTING",72,"E2E_DEVICE_CHANGED",73,"VIEWED_ONCE",74,"E2E_ENCRYPTED_NOW",75,"BLUE_MSG_BSP_FB_TO_BSP_PREMISE",76,"BLUE_MSG_BSP_FB_TO_SELF_FB",77,"BLUE_MSG_BSP_FB_TO_SELF_PREMISE",78,"BLUE_MSG_BSP_FB_UNVERIFIED",79,"BLUE_MSG_BSP_FB_UNVERIFIED_TO_SELF_PREMISE_VERIFIED",80,"BLUE_MSG_BSP_FB_VERIFIED",81,"BLUE_MSG_BSP_FB_VERIFIED_TO_SELF_PREMISE_UNVERIFIED",82,"BLUE_MSG_BSP_PREMISE_TO_SELF_PREMISE",83,"BLUE_MSG_BSP_PREMISE_UNVERIFIED",84,"BLUE_MSG_BSP_PREMISE_UNVERIFIED_TO_SELF_PREMISE_VERIFIED",85,"BLUE_MSG_BSP_PREMISE_VERIFIED",86,"BLUE_MSG_BSP_PREMISE_VERIFIED_TO_SELF_PREMISE_UNVERIFIED",87,"BLUE_MSG_CONSUMER_TO_BSP_FB_UNVERIFIED",88,"BLUE_MSG_CONSUMER_TO_BSP_PREMISE_UNVERIFIED",89,"BLUE_MSG_CONSUMER_TO_SELF_FB_UNVERIFIED",90,"BLUE_MSG_CONSUMER_TO_SELF_PREMISE_UNVERIFIED",91,"BLUE_MSG_SELF_FB_TO_BSP_PREMISE",92,"BLUE_MSG_SELF_FB_TO_SELF_PREMISE",93,"BLUE_MSG_SELF_FB_UNVERIFIED",94,"BLUE_MSG_SELF_FB_UNVERIFIED_TO_SELF_PREMISE_VERIFIED",95,"BLUE_MSG_SELF_FB_VERIFIED",96,"BLUE_MSG_SELF_FB_VERIFIED_TO_SELF_PREMISE_UNVERIFIED",97,"BLUE_MSG_SELF_PREMISE_TO_BSP_PREMISE",98,"BLUE_MSG_SELF_PREMISE_UNVERIFIED",99,"BLUE_MSG_SELF_PREMISE_VERIFIED",100,"BLUE_MSG_TO_BSP_FB",101,"BLUE_MSG_TO_CONSUMER",102,"BLUE_MSG_TO_SELF_FB",103,"BLUE_MSG_UNVERIFIED_TO_BSP_FB_VERIFIED",104,"BLUE_MSG_UNVERIFIED_TO_BSP_PREMISE_VERIFIED",105,"BLUE_MSG_UNVERIFIED_TO_SELF_FB_VERIFIED",106,"BLUE_MSG_UNVERIFIED_TO_VERIFIED",107,"BLUE_MSG_VERIFIED_TO_BSP_FB_UNVERIFIED",108,"BLUE_MSG_VERIFIED_TO_BSP_PREMISE_UNVERIFIED",109,"BLUE_MSG_VERIFIED_TO_SELF_FB_UNVERIFIED",110,"BLUE_MSG_VERIFIED_TO_UNVERIFIED",111,"BLUE_MSG_BSP_FB_UNVERIFIED_TO_BSP_PREMISE_VERIFIED",112,"BLUE_MSG_BSP_FB_UNVERIFIED_TO_SELF_FB_VERIFIED",113,"BLUE_MSG_BSP_FB_VERIFIED_TO_BSP_PREMISE_UNVERIFIED",114,"BLUE_MSG_BSP_FB_VERIFIED_TO_SELF_FB_UNVERIFIED",115,"BLUE_MSG_SELF_FB_UNVERIFIED_TO_BSP_PREMISE_VERIFIED",116,"BLUE_MSG_SELF_FB_VERIFIED_TO_BSP_PREMISE_UNVERIFIED",117,"E2E_IDENTITY_UNAVAILABLE",118,"GROUP_CREATING",119,"GROUP_CREATE_FAILED",120,"GROUP_BOUNCED",121,"BLOCK_CONTACT",122,"EPHEMERAL_SETTING_NOT_APPLIED",123,"SYNC_FAILED",124,"SYNCING",125,"BIZ_PRIVACY_MODE_INIT_FB",126,"BIZ_PRIVACY_MODE_INIT_BSP",127,"BIZ_PRIVACY_MODE_TO_FB",128,"BIZ_PRIVACY_MODE_TO_BSP",129,"DISAPPEARING_MODE",130,"E2E_DEVICE_FETCH_FAILED",131,"ADMIN_REVOKE",132,"GROUP_INVITE_LINK_GROWTH_LOCKED",133,"COMMUNITY_LINK_PARENT_GROUP",134,"COMMUNITY_LINK_SIBLING_GROUP",135,"COMMUNITY_LINK_SUB_GROUP",136,"COMMUNITY_UNLINK_PARENT_GROUP",137,"COMMUNITY_UNLINK_SIBLING_GROUP",138,"COMMUNITY_UNLINK_SUB_GROUP",139,"GROUP_PARTICIPANT_ACCEPT",140,"GROUP_PARTICIPANT_LINKED_GROUP_JOIN",141,"COMMUNITY_CREATE",142,"EPHEMERAL_KEEP_IN_CHAT",143,"GROUP_MEMBERSHIP_JOIN_APPROVAL_REQUEST",144,"GROUP_MEMBERSHIP_JOIN_APPROVAL_MODE",145,"INTEGRITY_UNLINK_PARENT_GROUP",146,"COMMUNITY_PARTICIPANT_PROMOTE",147,"COMMUNITY_PARTICIPANT_DEMOTE",148,"COMMUNITY_PARENT_GROUP_DELETED",149,"COMMUNITY_LINK_PARENT_GROUP_MEMBERSHIP_APPROVAL",150,"GROUP_PARTICIPANT_JOINED_GROUP_AND_PARENT_GROUP",151,"MASKED_THREAD_CREATED",152,"MASKED_THREAD_UNMASKED",153,"BIZ_CHAT_ASSIGNMENT",154,"CHAT_PSA",155,"CHAT_POLL_CREATION_MESSAGE",156,"CAG_MASKED_THREAD_CREATED",157,"COMMUNITY_PARENT_GROUP_SUBJECT_CHANGED",158,"CAG_INVITE_AUTO_ADD",159,"BIZ_CHAT_ASSIGNMENT_UNASSIGN",160,"CAG_INVITE_AUTO_JOINED",161,"SCHEDULED_CALL_START_MESSAGE",162,"COMMUNITY_INVITE_RICH",163,"COMMUNITY_INVITE_AUTO_ADD_RICH",164,"SUB_GROUP_INVITE_RICH",165,"SUB_GROUP_PARTICIPANT_ADD_RICH",166,"COMMUNITY_LINK_PARENT_GROUP_RICH",167,"COMMUNITY_PARTICIPANT_ADD_RICH",168,"SILENCED_UNKNOWN_CALLER_AUDIO",169,"SILENCED_UNKNOWN_CALLER_VIDEO",170,"GROUP_MEMBER_ADD_MODE",171,"GROUP_MEMBERSHIP_JOIN_APPROVAL_REQUEST_NON_ADMIN_ADD",172,"COMMUNITY_CHANGE_DESCRIPTION",173,"SENDER_INVITE",174,"RECEIVER_INVITE",175,"COMMUNITY_ALLOW_MEMBER_ADDED_GROUPS",176,"PINNED_MESSAGE_IN_CHAT",177,"PAYMENT_INVITE_SETUP_INVITER",178,"PAYMENT_INVITE_SETUP_INVITEE_RECEIVE_ONLY",179,"PAYMENT_INVITE_SETUP_INVITEE_SEND_AND_RECEIVE",180,"LINKED_GROUP_CALL_START",181,"REPORT_TO_ADMIN_ENABLED_STATUS",182,"EMPTY_SUBGROUP_CREATE",183,"SCHEDULED_CALL_CANCEL",184,"SUBGROUP_ADMIN_TRIGGERED_AUTO_ADD_RICH",185,"GROUP_CHANGE_RECENT_HISTORY_SHARING",186,"PAID_MESSAGE_SERVER_CAMPAIGN_ID",187,"GENERAL_CHAT_CREATE",188,"GENERAL_CHAT_ADD",189,"GENERAL_CHAT_AUTO_ADD_DISABLED",190,"SUGGESTED_SUBGROUP_ANNOUNCE",191,"BIZ_BOT_1P_MESSAGING_ENABLED",192,"CHANGE_USERNAME",193,"BIZ_COEX_PRIVACY_INIT_SELF",194,"BIZ_COEX_PRIVACY_TRANSITION_SELF",195,"SUPPORT_AI_EDUCATION",196,"BIZ_BOT_3P_MESSAGING_ENABLED",197,"REMINDER_SETUP_MESSAGE",198,"REMINDER_SENT_MESSAGE",199,"REMINDER_CANCEL_MESSAGE",200,"BIZ_COEX_PRIVACY_INIT",201,"BIZ_COEX_PRIVACY_TRANSITION",202,"GROUP_DEACTIVATED",203,"COMMUNITY_DEACTIVATE_SIBLING_GROUP",204,"EVENT_UPDATED",205,"EVENT_CANCELED",206,"COMMUNITY_OWNER_UPDATED",207,"COMMUNITY_SUB_GROUP_VISIBILITY_HIDDEN",208,"CAPI_GROUP_NE2EE_SYSTEM_MESSAGE",209,"STATUS_MENTION",210,"USER_CONTROLS_SYSTEM_MESSAGE",211,"SUPPORT_SYSTEM_MESSAGE",212,"CHANGE_LID",213,"BIZ_CUSTOMER_3PD_DATA_SHARING_OPT_IN_MESSAGE",214,"BIZ_CUSTOMER_3PD_DATA_SHARING_OPT_OUT_MESSAGE",215,"CHANGE_LIMIT_SHARING",216,"GROUP_MEMBER_LINK_MODE",217,"BIZ_AUTOMATICALLY_LABELED_CHAT_SYSTEM_MESSAGE",218,"PHONE_NUMBER_HIDING_CHAT_DEPRECATED_MESSAGE",219,"QUARANTINED_MESSAGE",220,"GROUP_MEMBER_SHARE_GROUP_HISTORY_MODE",221,"GROUP_OPEN_BOT_ADDED",222,"GROUP_TEE_BOT_ADDED",223,"CONTACT_INFO",224,"SCHEDULED_MESSAGE_CREATED",225,"IDENTITY_TRUST_MARKED",226,"IDENTITY_TRUST_UNMARKED",227,"IDENTITY_TRUST_REVOKED",228,"CTWA_CONSUMER_DISCLOSURE",230,"CHANGE_ACP2_SETTING",240,"BIZ_CALLBACK_DISABLED",244,"BIZ_CALLBACK_ENABLED",247,"EPHEMERAL_CHANGED_FOR_COEX",248,"UGC_BOT_PROFILE_UPDATED",249,"ORDER_EPHEMERAL_EXEMPTION",250,"GROUP_DEFAULT_SUB_GROUP_DEMOTE",251,"BIZ_BUSINESS_BROADCAST_ENTRY_POINT",252,"BOT_INLINE_TOS_CHAT",253,"CAMEO_CHAT_CREATED",254,"SENDER_SIDE_CONTACT_INFO",255,"CAMEO_TRANSITIONED",256,"CAMEO_REGISTERED_WITH_NEW_CHAT",257,"PRIVACY_SYSTEM_MESSAGE",258,"BIZ_AI_LEARNING_ENABLED_DISCLOSURE",259,"BIZ_AI_LEARNING_DISABLED_DISCLOSURE",260,"BIZ_AI_REPLIES_MUTED_HISTORICAL_CHAT",261,"INVITE_FROM_IG",262,"GROUP_ADMIN_FIRST_JOIN_VIA_LINK",263,"GROUP_ADMIN_FLOOD_JOIN_VIA_LINK",264,"BIZ_AI_REPLIES_MUTED_IRRELEVANT_HISTORICAL_CHAT",265,"PENDING_INVITE_CREATED",266,"CAMEO_CHAT_EXPIRED",267,"GROUP_PUSHNAME_SHARED",270,"BIZ_POST_SEND_OPT_OUT",271,"BB_PRO_BROADCAST_CHAT_CARD",272,"BOT_PROACTIVE_MESSAGE_ENABLED",273,"BOT_PROACTIVE_MESSAGE_DISABLED",274,"BOT_PROACTIVE_MESSAGE_FIRST_TIME",275,"DYNAMIC_AUDIENCE_LIST_CREATE",276,"DYNAMIC_AUDIENCE_LIST_UPDATE_LINK",277,"CHAT_WITH_BUSINESS_IN_DIRECTORY",283,"META_AI_THREAD_CREATED",284,"META_AI_CONNECTOR_LINKED",285,"SPLIT_PAYMENT_MARKED_AS_PAID",289,"POLL_OPTIONS_REMOVED",290,"POLL_ADDED_OPTION_REMOVED",291,"POLL_OPTION_ADDED",292,"GROUP_CUSTOM_REACTIONS",293,"SCHEDULED_MESSAGE_DELETED",294]));}));
$lazy(proto,"WebNotificationsInfo",()=>$M("proto.WebNotificationsInfo",[[2,"timestamp",6,4],[3,"unreadChats",3,4],[4,"notifyMessageCount",3,4],[5,"notifyMessages",16,1,"proto.WebMessageInfo"]],0,0));

/** WhatsApp Web client revision this schema was extracted from. */
export const revision = 1060740457;

/** WhatsApp Web version of that revision, in the `[2, 3000, revision]` form Baileys uses. */
export const waVersion = [2, 3000, 1060740457];
