// Compact, zero-Op single-pass flat-buffer protobuf runtime embedded into generated index.js.
// Keeps full API compatibility with protobufjs static-module output (create, encode, decode,
// fromObject, toObject, toJSON, getTypeUrl, Writer/Reader interop, Long, recursionLimit).

import $protobuf from "protobufjs/minimal.js";
import Long from "long";

if (!$protobuf.util.Long) {
	$protobuf.util.Long = Long;
	$protobuf.configure();
}

const $Long = $protobuf.util.Long;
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

// Single-pass scratch buffer (8 KB, replacing protobufjs Writer's 8 KB slab pool).
// Allocated with allocUnsafeSlow so its ArrayBuffer is never shared with Node's Buffer pool.
// Grows temporarily for large messages and resets to 8 KB after finish so retained memory stays bounded.
const _BASE_CAP = 8192;
const _hasBuf = typeof Buffer !== "undefined";
const _allocScratch = _hasBuf ? (n => Buffer.allocUnsafeSlow(n)) : (n => new Uint8Array(n));
const _allocBuf = _hasBuf ? (n => Buffer.allocUnsafe(n)) : (n => new Uint8Array(n));
const _emptyBuf = _hasBuf ? Buffer.alloc(0) : new Uint8Array(0);
let _eb = _allocScratch(_BASE_CAP);
let _ep = 0;

function _grow(need) {
	let cap = _eb.length;
	while (cap < need) cap <<= 1;
	const next = _allocScratch(cap);
	if (_ep > 0) {
		if (_hasBuf) _eb.copy(next, 0, 0, _ep);
		else next.set(_eb.subarray(0, _ep));
	}
	_eb = next;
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

// --- Single-pass write primitives into _eb at _ep ---
function _v32Len(v) {
	v >>>= 0;
	return v < 128 ? 1 : v < 16384 ? 2 : v < 2097152 ? 3 : v < 268435456 ? 4 : 5;
}

function _wV32At(v, b, p) {
	v >>>= 0;
	while (v > 127) {
		b[p++] = (v & 127) | 128;
		v >>>= 7;
	}
	b[p++] = v;
	return p;
}

function _wV32(v) {
	v >>>= 0;
	if (_ep + 5 > _eb.length) _grow(_ep + 5);
	const b = _eb;
	let p = _ep;
	while (v > 127) {
		b[p++] = (v & 127) | 128;
		v >>>= 7;
	}
	b[p++] = v;
	_ep = p;
}

function _wTag(tag) {
	if (_ep + 6 > _eb.length) _grow(_ep + 6);
	if (tag < 128) _eb[_ep++] = tag;
	else _ep = _wV32At(tag, _eb, _ep);
}

function _patchLen(lp) {
	const sl = _ep - lp - 1;
	if (sl < 128) {
		_eb[lp] = sl;
		return;
	}
	const vl = _v32Len(sl);
	if (_ep + vl - 1 > _eb.length) _grow(_ep + vl - 1);
	_eb.copyWithin(lp + vl, lp + 1, _ep);
	_wV32At(sl, _eb, lp);
	_ep += vl - 1;
}

function _wU64Bits(lo, hi) {
	if (_ep + 10 > _eb.length) _grow(_ep + 10);
	const b = _eb;
	let p = _ep;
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
	_ep = p;
}

function _wI32(v) {
	v |= 0;
	if (v >= 0) _wV32(v);
	else _wU64Bits(v >>> 0, 0xffffffff);
}

let _tLo = 0;
let _tHi = 0;

function _toBits(v) {
	if (typeof v === "number") {
		if (v === 0) { _tLo = 0; _tHi = 0; return; }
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
		const l = $Long.fromString(v);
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

function _wV64(v, zz) {
	if (typeof v === "number" && !zz && v >= 0 && v < 4294967296) {
		_wV32(v);
		return;
	}
	_toBits(v);
	let lo = _tLo, hi = _tHi;
	if (zz) {
		const mask = hi >> 31;
		hi = (((hi << 1) | (lo >>> 31)) ^ mask) >>> 0;
		lo = ((lo << 1) ^ mask) >>> 0;
	}
	_wU64Bits(lo, hi);
}

function _wF32(v) {
	if (_ep + 4 > _eb.length) _grow(_ep + 4);
	const b = _eb;
	let p = _ep;
	b[p] = v & 255;
	b[p + 1] = (v >>> 8) & 255;
	b[p + 2] = (v >>> 16) & 255;
	b[p + 3] = (v >>> 24) & 255;
	_ep = p + 4;
}

function _wFloat(v) {
	_f32[0] = v;
	if (_ep + 4 > _eb.length) _grow(_ep + 4);
	const b = _eb;
	let p = _ep;
	b[p] = _f8[0]; b[p + 1] = _f8[1]; b[p + 2] = _f8[2]; b[p + 3] = _f8[3];
	_ep = p + 4;
}

function _wDouble(v) {
	_f64[0] = v;
	if (_ep + 8 > _eb.length) _grow(_ep + 8);
	const b = _eb;
	let p = _ep;
	b[p] = _f8[0]; b[p + 1] = _f8[1]; b[p + 2] = _f8[2]; b[p + 3] = _f8[3];
	b[p + 4] = _f8[4]; b[p + 5] = _f8[5]; b[p + 6] = _f8[6]; b[p + 7] = _f8[7];
	_ep = p + 8;
}

// Single-pass UTF-8 string write: fast ASCII path writes directly into _eb with 1 scan!
function _wStrVal(s) {
	const n = s.length;
	if (n === 0) {
		if (_ep + 1 > _eb.length) _grow(_ep + 1);
		_eb[_ep++] = 0;
		return;
	}
	if (n < 128) {
		const need = _ep + 1 + n * 3;
		if (need > _eb.length) _grow(need);
		const b = _eb;
		const lenPos = _ep;
		let p = lenPos + 1;
		let i = 0;
		for (; i < n; i++) {
			const c = s.charCodeAt(i);
			if (c >= 128) break;
			b[p++] = c;
		}
		if (i === n) {
			b[lenPos] = n;
			_ep = p;
			return;
		}
		// Non-ASCII tail: continue UTF-8 encoding from i
		for (; i < n; i++) {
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
		const bl = p - lenPos - 1;
		if (bl < 128) {
			b[lenPos] = bl;
			_ep = p;
		} else {
			const vl = _v32Len(bl);
			if (p + vl - 1 > b.length) _grow(p + vl - 1);
			_eb.copyWithin(lenPos + vl, lenPos + 1, p);
			_wV32At(bl, _eb, lenPos);
			_ep = p + vl - 1;
		}
		return;
	}
	const maxBytes = n * 3;
	const need = _ep + 5 + maxBytes;
	if (need > _eb.length) _grow(need);
	const lenPos = _ep;
	const res = _te.encodeInto(s, _eb.subarray(lenPos + 5));
	const bl = res.written;
	const vl = _v32Len(bl);
	if (vl < 5) _eb.copyWithin(lenPos + vl, lenPos + 5, lenPos + 5 + bl);
	_wV32At(bl, _eb, lenPos);
	_ep = lenPos + vl + bl;
}

function _wBytVal(v) {
	if (typeof v === "string") {
		const n = $util.base64.length(v);
		const vl = _v32Len(n);
		if (_ep + vl + n > _eb.length) _grow(_ep + vl + n);
		_ep = _wV32At(n, _eb, _ep);
		$util.base64.decode(v, _eb, _ep);
		_ep += n;
		return;
	}
	const n = v.length >>> 0;
	const vl = n < 128 ? 1 : _v32Len(n);
	if (_ep + vl + n > _eb.length) _grow(_ep + vl + n);
	if (n < 128) _eb[_ep++] = n;
	else _ep = _wV32At(n, _eb, _ep);
	if (n) { _eb.set(v, _ep); _ep += n; }
}

// Single-pass length-delimited submessage write: reserve 1 byte, encode child, patch length!
function _wMsgVal(v, cls, depth) {
	if (_ep + 1 > _eb.length) _grow(_ep + 1);
	const lenPos = _ep;
	_ep = lenPos + 1;
	cls._enc(v, depth + 1);
	const sl = _ep - lenPos - 1;
	if (sl < 128) {
		_eb[lenPos] = sl;
	} else {
		const vl = _v32Len(sl);
		if (_ep + vl - 1 > _eb.length) _grow(_ep + vl - 1);
		_eb.copyWithin(lenPos + vl, lenPos + 1, _ep);
		_wV32At(sl, _eb, lenPos);
		_ep += vl - 1;
	}
}

// Fused single-check tag + scalar encoders (1 bounds check, local cursor p, zero nested calls).
function _eV32(tag, v) {
	v >>>= 0;
	if (_ep + 10 > _eb.length) _grow(_ep + 10);
	const b = _eb;
	let p = _ep;
	if (tag < 128) b[p++] = tag; else p = _wV32At(tag, b, p);
	if (v < 128) b[p++] = v; else p = _wV32At(v, b, p);
	_ep = p;
}

function _eI32(tag, v) {
	v |= 0;
	if (_ep + 15 > _eb.length) _grow(_ep + 15);
	const b = _eb;
	let p = _ep;
	if (tag < 128) b[p++] = tag; else p = _wV32At(tag, b, p);
	if (v >= 0) {
		if (v < 128) b[p++] = v; else p = _wV32At(v, b, p);
		_ep = p;
	} else {
		_ep = p;
		_wU64Bits(v >>> 0, 0xffffffff);
	}
}

function _eBool(tag, v) {
	if (_ep + 6 > _eb.length) _grow(_ep + 6);
	const b = _eb;
	let p = _ep;
	if (tag < 128) b[p++] = tag; else p = _wV32At(tag, b, p);
	b[p++] = v ? 1 : 0;
	_ep = p;
}

function _eV64(tag, v) {
	if (typeof v === "number" && v >= 0 && v < 4294967296) {
		_eV32(tag, v);
		return;
	}
	if (_ep + 15 > _eb.length) _grow(_ep + 15);
	if (tag < 128) _eb[_ep++] = tag; else _ep = _wV32At(tag, _eb, _ep);
	_toBits(v);
	_wU64Bits(_tLo, _tHi);
}

function _eStr(tag, s) {
	const n = s.length;
	if (n === 0) {
		if (_ep + 6 > _eb.length) _grow(_ep + 6);
		if (tag < 128) _eb[_ep++] = tag; else _ep = _wV32At(tag, _eb, _ep);
		_eb[_ep++] = 0;
		return;
	}
	if (n < 128) {
		const need = _ep + 6 + n * 3;
		if (need > _eb.length) _grow(need);
		const b = _eb;
		let p = _ep;
		if (tag < 128) b[p++] = tag; else p = _wV32At(tag, b, p);
		const lenPos = p++;
		let i = 0;
		for (; i < n; i++) {
			const c = s.charCodeAt(i);
			if (c >= 128) break;
			b[p++] = c;
		}
		if (i === n) {
			b[lenPos] = n;
			_ep = p;
			return;
		}
		for (; i < n; i++) {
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
		const bl = p - lenPos - 1;
		if (bl < 128) {
			b[lenPos] = bl;
			_ep = p;
		} else {
			const vl = _v32Len(bl);
			if (p + vl - 1 > b.length) _grow(p + vl - 1);
			_eb.copyWithin(lenPos + vl, lenPos + 1, p);
			_wV32At(bl, _eb, lenPos);
			_ep = p + vl - 1;
		}
		return;
	}
	_wTag(tag);
	_wStrVal(s);
}

function _eByt(tag, v) {
	if (typeof v === "string") {
		_wTag(tag);
		_wBytVal(v);
		return;
	}
	const n = v.length >>> 0;
	const need = _ep + 10 + n;
	if (need > _eb.length) _grow(need);
	const b = _eb;
	let p = _ep;
	if (tag < 128) b[p++] = tag; else p = _wV32At(tag, b, p);
	if (n < 128) b[p++] = n; else p = _wV32At(n, b, p);
	if (n) { b.set(v, p); p += n; }
	_ep = p;
}

function _eMsg(tag, v, cls, depth) { _wTag(tag); _wMsgVal(v, cls, depth); }

function _finishEncode(savedEp, w) {
	const len = _ep - savedEp;
	let out;
	if (_hasBuf) {
		out = Buffer.allocUnsafe(len);
		if (len) _eb.copy(out, 0, savedEp, _ep);
	} else {
		out = _eb.slice(savedEp, _ep);
	}
	_ep = savedEp;
	if (savedEp === 0 && _eb.length > _BASE_CAP) _eb = _allocScratch(_BASE_CAP);
	if (w !== undefined) {
		if (len) {
			if (w.raw) w.raw(out);
			else w._push(_writeRawBytes, len, out);
		}
		return w;
	}
	return new Encoded(out);
}

// --- Decode primitives ---
function _readUtf8Slow(b, p, end, prefix) {
	let s = prefix;
	while (p < end) {
		const c0 = b[p++];
		if (c0 < 128) s += String.fromCharCode(c0);
		else if (c0 >= 192 && c0 < 224) {
			s += String.fromCharCode(((c0 & 31) << 6) | (b[p++] & 63));
		} else if (c0 >= 224 && c0 < 240) {
			s += String.fromCharCode(((c0 & 15) << 12) | ((b[p++] & 63) << 6) | (b[p++] & 63));
		} else {
			let c = ((c0 & 7) << 18) | ((b[p++] & 63) << 12) | ((b[p++] & 63) << 6) | (b[p++] & 63);
			c -= 65536;
			s += String.fromCharCode(55296 + (c >> 10), 56320 + (c & 1023));
		}
	}
	return s;
}

function _rUtf8(b, start, end) {
	if (start === end) return "";
	if (b.utf8Slice) return b.utf8Slice(start, end);
	const len = end - start;
	if (len > 32) return _td.decode(b.subarray(start, end));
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
	if (!zz && p + 5 <= end) {
		let c = b[p];
		if (c < 128) { _rPos = p + 1; return new $Long(c, 0, unsigned); }
		let lo = c & 127;
		c = b[p + 1];
		lo |= (c & 127) << 7;
		if (c < 128) { _rPos = p + 2; return new $Long(lo, 0, unsigned); }
		c = b[p + 2];
		lo |= (c & 127) << 14;
		if (c < 128) { _rPos = p + 3; return new $Long(lo, 0, unsigned); }
		c = b[p + 3];
		lo |= (c & 127) << 21;
		if (c < 128) { _rPos = p + 4; return new $Long(lo, 0, unsigned); }
		c = b[p + 4];
		lo = (lo | ((c & 127) << 28)) | 0;
		const hi = (c & 127) >> 4;
		if (c < 128) { _rPos = p + 5; return new $Long(lo, hi, unsigned); }
	}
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
			return new $Long(lo | 0, hi | 0, unsigned);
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
		return new $Long(lo | 0, hi | 0, unsigned);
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
			return new $Long(lo | 0, hi | 0, unsigned);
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
	return new $Long(lo, hi, unsigned);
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

function _skip(b, p, end, wt, depth) {
	if (depth > 100) throw new Error("maximum nesting depth exceeded");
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

const _WT = [1, 5, 0, 0, 0, 0, 0, 0, 5, 5, 1, 1, 0, 2, 2, 0, 2, 2];

function _wScalar(tc, v) {
	switch (tc) {
		case 0: _wDouble(v); return;
		case 1: _wFloat(v); return;
		case 2: case 15: _wI32(v); return;
		case 3: _wV32(v); return;
		case 4: _wV32(((v << 1) ^ (v >> 31)) >>> 0); return;
		case 5: case 6: _wV64(v, false); return;
		case 7: _wV64(v, true); return;
		case 8: case 9: _wF32(v >>> 0); return;
		case 10: case 11: _toBits(v); _wF32(_tLo); _wF32(_tHi); return;
		case 12:
			if (_ep + 1 > _eb.length) _grow(_ep + 1);
			_eb[_ep++] = v ? 1 : 0;
			return;
		case 13: _wStrVal(v); return;
		case 14: _wBytVal(v); return;
	}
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
			if (p < end && b[p] < 128) { _rPos = p + 1; return b[p] !== 0; }
			return _rV32Slow(b, p, end) !== 0;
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
			return len === 0 ? _emptyBuf : b.subarray(p, e);
		}
	}
}

function _decOther(m, byId, tag, b, p, end, depth) {
	const f = byId[tag >>> 3];
	if (f === undefined) return _skip(b, p, end, tag & 7, depth);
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
			while (p < pe) { arr.push(_rScalar(tc, b, p, pe)); p = _rPos; }
			if (p !== pe) throw _oob(p, 0, pe);
			return p;
		}
		if (tc === 16) {
			let slen;
			if (p < end && b[p] < 128) slen = b[p++];
			else { slen = _rV32Slow(b, p, end); p = _rPos; }
			const se = p + slen;
			if (se > end) throw _oob(p, slen, end);
			arr.push(_getCls(f)._decode(b, p, se, depth + 1));
			return se;
		}
		arr.push(_rScalar(tc, b, p, end));
		return _rPos;
	}
	if (tc === 16) {
		let slen;
		if (p < end && b[p] < 128) slen = b[p++];
		else { slen = _rV32Slow(b, p, end); p = _rPos; }
		const se = p + slen;
		if (se > end) throw _oob(p, slen, end);
		m[f.name] = _getCls(f)._decode(b, p, se, depth + 1);
		return se;
	}
	m[f.name] = _rScalar(tc, b, p, end);
	return _rPos;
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
		},
		set(val) {
			Object.defineProperty(target, name, {
				value: val,
				enumerable: true,
				writable: true,
				configurable: true
			});
		}
	});
}

function _optGetter(name) {
	return function () {
		return hasOwn.call(this, name) && this[name] !== undefined && this[name] !== null ? name : undefined;
	};
}

function _optSetter(name) {
	return function (v) {
		if (v !== name) delete this[name];
	};
}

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
		const f = { id, name, tc, flags, tag, ref: r[4] || null, _cls: null, kt: r[5] || 0, ord: i };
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

function _encField(f, v, depth) {
	const tc = f.tc;
	const flags = f.flags;
	if (flags & 1) {
		const len = v.length;
		if (!len) return;
		if (flags & 2) {
			_wTag(f.tag);
			if (_ep + 1 > _eb.length) _grow(_ep + 1);
			const lenPos = _ep;
			_ep = lenPos + 1;
			for (let i = 0; i < len; i++) _wScalar(tc, v[i]);
			const inner = _ep - lenPos - 1;
			if (inner < 128) _eb[lenPos] = inner;
			else {
				const vl = _v32Len(inner);
				if (_ep + vl - 1 > _eb.length) _grow(_ep + vl - 1);
				_eb.copyWithin(lenPos + vl, lenPos + 1, _ep);
				_wV32At(inner, _eb, lenPos);
				_ep += vl - 1;
			}
			return;
		}
		if (tc === 16) {
			const cls = _getCls(f);
			for (let i = 0; i < len; i++) { _wTag(f.tag); _wMsgVal(v[i], cls, depth); }
		} else {
			for (let i = 0; i < len; i++) { _wTag(f.tag); _wScalar(tc, v[i]); }
		}
		return;
	}
	if (tc === 16) {
		_wTag(f.tag);
		_wMsgVal(v, _getCls(f), depth);
		return;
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
			_wTag(f.tag);
			if (_ep + 1 > _eb.length) _grow(_ep + 1);
			const lenPos = _ep;
			_ep = lenPos + 1;
			_wTag(kTag);
			_wScalar(ktc, kv);
			_wTag(vTag);
			if (vtc === 16) _wMsgVal(mv, vcls, depth);
			else _wScalar(vtc, mv);
			const elen = _ep - lenPos - 1;
			if (elen < 128) _eb[lenPos] = elen;
			else {
				const vl = _v32Len(elen);
				if (_ep + vl - 1 > _eb.length) _grow(_ep + vl - 1);
				_eb.copyWithin(lenPos + vl, lenPos + 1, _ep);
				_wV32At(elen, _eb, lenPos);
				_ep += vl - 1;
			}
		}
		return;
	}
	_wTag(f.tag);
	_wScalar(tc, v);
}

// Sparse single-pass encoder using Object.keys(m) (fast even when megamorphic!).
function _encSparse(m, byName, depth) {
	const ks = Object.keys(m);
	const n = ks.length;
	if (n === 0) return;
	if (n === 1) {
		const k = ks[0];
		const f = byName[k];
		if (f !== undefined) {
			const v = m[k];
			if (v != null) _encField(f, v, depth);
		}
		return;
	}
	if (n === 2) {
		const f0 = byName[ks[0]];
		const f1 = byName[ks[1]];
		if (f0 !== undefined && f1 !== undefined) {
			if (f0.ord <= f1.ord) {
				const v0 = m[f0.name]; if (v0 != null) _encField(f0, v0, depth);
				const v1 = m[f1.name]; if (v1 != null) _encField(f1, v1, depth);
			} else {
				const v1 = m[f1.name]; if (v1 != null) _encField(f1, v1, depth);
				const v0 = m[f0.name]; if (v0 != null) _encField(f0, v0, depth);
			}
		} else if (f0 !== undefined) {
			const v0 = m[f0.name]; if (v0 != null) _encField(f0, v0, depth);
		} else if (f1 !== undefined) {
			const v1 = m[f1.name]; if (v1 != null) _encField(f1, v1, depth);
		}
		return;
	}
	// Check if keys are already in ascending field-number order (zero sort allocation!)
	let prev = -1;
	let sorted = true;
	for (let i = 0; i < n; i++) {
		const f = byName[ks[i]];
		if (f === undefined) continue;
		if (f.ord < prev) { sorted = false; break; }
		prev = f.ord;
	}
	if (sorted) {
		for (let i = 0; i < n; i++) {
			const f = byName[ks[i]];
			if (f === undefined) continue;
			const v = m[f.name];
			if (v != null) _encField(f, v, depth);
		}
		return;
	}
	const list = [];
	for (let i = 0; i < n; i++) {
		const f = byName[ks[i]];
		if (f !== undefined && m[f.name] != null) list.push(f);
	}
	list.sort((a, b) => a.ord - b.ord);
	for (let i = 0; i < list.length; i++) {
		const f = list[i];
		_encField(f, m[f.name], depth);
	}
}

function _convertFromObj(f, v, depth, fullName) {
	const tc = f.tc;
	switch (tc) {
		case 0: case 1: return Number(v);
		case 2: return v | 0;
		case 3: case 8: return v >>> 0;
		case 4: case 9: return v | 0;
		case 5: case 7: case 11:
			return typeof v === "string" ? $Long.fromString(v, false) : typeof v === "number" ? $Long.fromNumber(v, false) : $Long.fromValue(v, false);
		case 6: case 10:
			return typeof v === "string" ? $Long.fromString(v, true) : typeof v === "number" ? $Long.fromNumber(v, true) : $Long.fromValue(v, true);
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
			if (!$util.isObject(v)) throw TypeError("." + fullName + "." + f.name + ": object expected");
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
		case 5: case 7: case 11: return $Long.ZERO;
		case 6: case 10: return $Long.UZERO;
		case 12: return false;
		case 13: return "";
		case 14: return emptyBytes;
		case 15: return 0;
		case 16: return null;
	}
	return null;
}

function _decodeSlow(decFn, r, l, depth) {
	if (r && r.buf instanceof Uint8Array) {
		const start = r.pos;
		const end = l === undefined ? r.len : start + l;
		if (end > r.len) throw _oob(start, end - start, r.len);
		const res = decFn(r.buf, start, end, depth);
		r.pos = end;
		return res;
	}
	if (Array.isArray(r)) {
		const b = Uint8Array.from(r);
		const end = l === undefined ? b.length : l;
		if (end > b.length) throw _oob(0, end, b.length);
		return decFn(b, 0, end, depth);
	}
	throw Error("illegal buffer");
}

// Build a Message class from a compact schema descriptor.
function $M(fullName, rawFields, oneofs, nestedFn, specialized) {
	const { fields, byName, byId, repeated, maps } = _compileFields(rawFields);
	const hasRep = repeated.length > 0;
	const hasMap = maps.length > 0;
	const sparse = fields.length > 8;

	const lastDot = fullName.lastIndexOf(".");
	const shortName = lastDot === -1 ? fullName : fullName.slice(lastDot + 1);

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
	Object.defineProperty(Msg, "name", { value: shortName, configurable: true });

	function RawMsg() {
		if (hasRep) for (let i = 0; i < repeated.length; i++) this[repeated[i]] = [];
		if (hasMap) for (let i = 0; i < maps.length; i++) this[maps[i]] = {};
	}
	RawMsg.prototype = Msg.prototype;

	for (let i = 0; i < fields.length; i++) {
		const f = fields[i];
		Msg.prototype[f.name] = _defaultFor(f);
		if (f.flags & 4) {
			Object.defineProperty(Msg.prototype, "_" + f.name, {
				get: _optGetter(f.name),
				set: _optSetter(f.name)
			});
		}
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

	Object.defineProperty(Msg, "_enc", {
		value: function _enc(m, depth) {
			if (depth > 100) throw Error("max depth exceeded");
			if (sparse) { _encSparse(m, byName, depth); return; }
			for (let i = 0; i < fields.length; i++) {
				const f = fields[i];
				const v = m[f.name];
				if (v != null && hasOwn.call(m, f.name)) _encField(f, v, depth);
			}
		},
		writable: true,
		configurable: true,
		enumerable: false
	});

	Msg.encode = function encode(m, w, q) {
		const depth = q === undefined ? 0 : q;
		if (depth > 100) throw Error("max depth exceeded");
		const savedEp = _ep;
		try {
			Msg._enc(m, depth);
			return _finishEncode(savedEp, w);
		} catch (err) {
			_ep = savedEp;
			if (savedEp === 0 && _eb.length > _BASE_CAP) _eb = _allocScratch(_BASE_CAP);
			throw err;
		}
	};

	Object.defineProperty(Msg, "_decode", {
		value: function _decode(b, p, end, depth) {
			if (depth > 100) throw Error("maximum nesting depth exceeded");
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
				if (tc === 17) {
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
						if (eid === 1) { mk = _rScalar(ktc, b, p, ee); p = _rPos; }
						else if (eid === 2) {
							if (vtc === 16) {
								let vlen;
								if (p < ee && b[p] < 128) vlen = b[p++];
								else { vlen = _rV32Slow(b, p, ee); p = _rPos; }
								const ve = p + vlen;
								if (ve > ee) throw _oob(p, vlen, ee);
								mv = _getCls(f)._decode(b, p, ve, depth + 1);
								p = ve;
							} else { mv = _rScalar(vtc, b, p, ee); p = _rPos; }
						} else p = _skip(b, p, ee, et & 7, depth + 1);
					}
					if (mk !== "__proto__") map[mk] = mv;
					p = ee;
				} else {
					p = _decOther(m, byId, tag, b, p, end, depth);
				}
			}
			if (p !== end) throw _oob(p, 0, end);
			return m;
		},
		writable: true,
		configurable: true,
		enumerable: false
	});

	Msg.decode = function decode(r, l, e, n) {
		const depth = n === undefined ? 0 : n;
		if (r instanceof Uint8Array) {
			const end = l === undefined ? r.length : l;
			if (end > r.length) throw _oob(0, end, r.length);
			return Msg._decode(r, 0, end, depth);
		}
		return _decodeSlow(Msg._decode, r, l, depth);
	};

	Msg.fromObject = function fromObject(d, n) {
		if (d instanceof Msg) return d;
		if (!$util.isObject(d)) throw TypeError("." + fullName + ": object expected");
		const depth = n === undefined ? 0 : n;
		if (depth > 100) throw Error("maximum nesting depth exceeded");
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
				for (let i = 0; i < v.length; i++) arr[i] = _convertFromObj(f, v[i], depth, fullName);
			} else if (f.tc === 17) {
				if (!$util.isObject(v)) throw TypeError("." + fullName + "." + k + ": object expected");
				const map = (m[k] = {});
				const vtc = f.kt >> 8;
				const vf = { tc: vtc, name: k, ref: f.ref, _cls: f._cls };
				for (const mk in v) {
					if (mk !== "__proto__" && hasOwn.call(v, mk)) map[mk] = _convertFromObj(vf, v[mk], depth, fullName);
				}
			} else {
				m[k] = _convertFromObj(f, v, depth, fullName);
			}
		}
		return m;
	};

	Msg.toObject = function toObject(m, o, q) {
		if (!o) o = {};
		const depth = q === undefined ? 0 : q;
		if (depth > 100) throw Error("maximum nesting depth exceeded");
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
				if ((f.flags & 1) || f.tc === 17 || (f.flags & 4) || (f.flags & 8)) continue;
				d[f.name] = f.tc === 16 ? null : _convertToObj(f, _defaultFor(f), o, depth);
			}
		}
		if (m) {
			for (let i = 0; i < fields.length; i++) {
				const f = fields[i];
				const k = f.name;
				if (!hasOwn.call(m, k)) continue;
				const v = m[k];
				if (v == null) continue;
				if (f.flags & 1) {
					if (v.length) {
						const arr = new Array(v.length);
						for (let j = 0; j < v.length; j++) arr[j] = _convertToObj(f, v[j], o, depth);
						d[k] = arr;
					}
				} else if (f.tc === 17) {
					const ks = Object.keys(v);
					if (ks.length) {
						const map = {};
						const vtc = f.kt >> 8;
						const vf = { tc: vtc, ref: f.ref, _cls: f._cls };
						for (let j = 0; j < ks.length; j++) {
							const mk = ks[j];
							map[mk] = _convertToObj(vf, v[mk], o, depth);
						}
						d[k] = map;
					}
				} else {
					d[k] = _convertToObj(f, v, o, depth);
					if (o.oneofs && (f.flags & 4)) d["_" + k] = k;
				}
			}
		}
		if (o.oneofs && oneofs) {
			for (let i = 0; i < oneofs.length; i += 2) {
				const oname = oneofs[i];
				const ofields = oneofs[i + 1];
				for (let j = ofields.length - 1; j >= 0; j--) {
					if (d[ofields[j]] !== undefined) { d[oname] = ofields[j]; break; }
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

	if (specialized) specialized(Msg, RawMsg, byId, byName);

	if (nestedFn) nestedFn(Msg);
	return Msg;
}
