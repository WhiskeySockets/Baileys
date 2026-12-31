// Runtime of the generated bindings. codegen.mjs copies this file to the top of index.js and adds
// one `$M(...)` or `$E(...)` call per message or enum of WAProto.proto below it.
//
// It replaces the static code protobufjs-cli writes (one copy of create, encode, decode, fromObject,
// toObject and toJSON per message) with one shared implementation that reads compact field lists.
// What callers see stays the same as with that static code, on valid and on broken input alike;
// test/pbjs-parity.test.mjs compares the two over the whole schema. It still uses protobufjs for
// Reader, Writer, Long set-up and utilities, so messages mix freely with a caller's own protobufjs.
//
/*! Parts of this file follow protobuf.js (varint, 64-bit, UTF-8 and group handling),
 * https://github.com/protobufjs/protobuf.js:
 *
 * Copyright (c) 2016, Daniel Wirtz  All rights reserved.
 *
 * Redistribution and use in source and binary forms, with or without
 * modification, are permitted provided that the following conditions are
 * met:
 *
 * * Redistributions of source code must retain the above copyright
 *   notice, this list of conditions and the following disclaimer.
 * * Redistributions in binary form must reproduce the above copyright
 *   notice, this list of conditions and the following disclaimer in the
 *   documentation and/or other materials provided with the distribution.
 * * Neither the name of its author, nor the names of its contributors
 *   may be used to endorse or promote products derived from this software
 *   without specific prior written permission.
 *
 * THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS
 * "AS IS" AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT
 * LIMITED TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR
 * A PARTICULAR PURPOSE ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT
 * OWNER OR CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL,
 * SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT
 * LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE,
 * DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY
 * THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT
 * (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
 * OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
 */
//
// How it works:
// - Encoding writes straight into one scratch buffer (`_eb`, filled up to `_ep`) and copies the result
//   out. A nested message is written after one reserved length byte; `_close` fills it in and moves the
//   content along when the length needs more bytes.
// - Decoding passes the position as an argument and returns values directly. A read that moves the
//   position by an unknown amount leaves the new one in `_rPos`.
// - Every class and enum is complete from the start: an ordinary property with all its members, as in the
//   code of protobufjs-cli. Specialized operations access fields directly. Generic operations build
//   their field tables on first use, because most programs use few messages.

import $protobuf from "protobufjs/minimal.js";
import Long from "long";

if (!$protobuf.util.Long) {
	$protobuf.util.Long = Long;
	$protobuf.configure();
}

const $util = $protobuf.util, $Long = $util.Long, $Reader = $protobuf.Reader, $Writer = $protobuf.Writer;
const $root = $protobuf.roots["default"] || ($protobuf.roots["default"] = {});
const $Buffer = $util.Buffer;
const hasOwn = Object.prototype.hasOwnProperty;

// Field type codes, shared with codegen.mjs:
//   0 double   1 float    2 int32     3 uint32   4 sint32    5 int64     6 uint64  7 sint64   8 fixed32
//   9 sfixed32 10 fixed64 11 sfixed64 12 bool    13 string   14 bytes    15 enum   16 message 17 map
const _WIRE = [1, 5, 0, 0, 0, 0, 0, 0, 5, 5, 1, 1, 0, 2, 2, 0, 2, 2];
// Field flags.
const REPEATED = 1, PACKED = 2, OPTIONAL = 4, ONEOF = 8;

// --- Encoding: the scratch buffer ---

const _alloc = $Buffer ? n => $Buffer.allocUnsafe(n) : n => new Uint8Array(n);
const _copy = $Buffer
	? (from, start, end, to) => from.copy(to, 0, start, end)
	: (from, start, end, to) => to.set(from.subarray(start, end));
// allocUnsafeSlow keeps the scratch buffer out of Node's shared Buffer pool.
const _allocScratch = $Buffer ? n => $Buffer.allocUnsafeSlow(n) : n => new Uint8Array(n);
const _base = _allocScratch(8192);
let _eb = _base;
let _ep = 0;
// Deferred patches [pos, lenOrKind, extra, val, ...] so large bodies avoid scratch _grow() and
// O(depth * size) _close() copyWithin shifts:
//   val === null : length varint at _eb[pos] (replaces 1 placeholder byte, adds `extra` bytes)
//   lenOrKind === -1 : deferred Uint8Array `val` inserted at _eb[pos] (adds `extra` = val.length bytes)
//   lenOrKind === -2 : deferred UTF-8 string `val` inserted at _eb[pos] (adds `extra` = byteLength bytes)
let _patches = null;
let _patchExtra = 0;
const _DEFER_THRESHOLD = 1536;

// Makes room up to `need`. A larger buffer lives until the outermost encode is done.
function _grow(need) {
	const next = _allocScratch(Math.max(need, _eb.length * 2));
	_copy(_eb, 0, _ep, next);
	_eb = next;
}

// Gives the scratch space of one encode call back, after success and after an exception. `start` is
// not 0 when a getter of a message that is being encoded calls encode() itself.
function _release(start, pStart, pExtraStart) {
	_ep = start;
	_patchExtra = pExtraStart;
	if (start === 0) {
		_eb = _base;
		_patches = null;
	} else if (_patches !== null) {
		if (pStart === 0) _patches = null;
		else _patches.length = pStart;
	}
}

function _finishEncode(start, pStart, pExtraStart, w) {
	if (_patches !== null && _patches.length > pStart) return _finishPatched(start, pStart, pExtraStart, w);
	const len = _ep - start;
	const out = _alloc(len);
	_copy(_eb, start, _ep, out);
	_release(start, pStart, pExtraStart);
	if (!w) return new Encoded(out);
	return len ? w._push(_writeBytes, len, out) : w;
}

function _applyPatch(out, dst, src, pos, kind, extra, val) {
	if (pos > src) {
		if ($Buffer) _eb.copy(out, dst, src, pos);
		else out.set(_eb.subarray(src, pos), dst);
		dst += pos - src;
	}
	if (val === null) return _putV32(kind, out, dst);
	if (kind === -1) {
		// Exactly `extra` bytes, as many as the length says.
		const vl = _taLength.call(val);
		if (vl < extra) out.fill(0, dst, dst + extra);
		out.set(vl > extra ? new Uint8Array(_taBuffer.call(val), _taByteOffset.call(val), extra) : val, dst);
		return dst + extra;
	}
	if ($Buffer) out.utf8Write(val, dst);
	else $util.utf8.write(val, out, dst);
	return dst + extra;
}

function _finishPatched(start, pStart, pExtraStart, w) {
	const pEnd = _patches.length;
	const count = (pEnd - pStart) >> 2;
	const len = _ep - start + (_patchExtra - pExtraStart);
	const out = _alloc(len);
	let src = start, dst = 0;
	if (count === 1) {
		const pos = _patches[pStart], kind = _patches[pStart + 1], val = _patches[pStart + 3];
		dst = _applyPatch(out, dst, src, pos, kind, _patches[pStart + 2], val);
		src = val === null ? pos + 1 : pos;
	} else if (count === 2) {
		const a = _patches[pStart] <= _patches[pStart + 4] ? pStart : pStart + 4;
		const b = a === pStart ? pStart + 4 : pStart;
		let pos = _patches[a], val = _patches[a + 3];
		dst = _applyPatch(out, dst, src, pos, _patches[a + 1], _patches[a + 2], val);
		src = val === null ? pos + 1 : pos;
		pos = _patches[b]; val = _patches[b + 3];
		dst = _applyPatch(out, dst, src, pos, _patches[b + 1], _patches[b + 2], val);
		src = val === null ? pos + 1 : pos;
	} else {
		let asc = true, desc = true;
		for (let i = pStart + 4; i < pEnd; i += 4) {
			const prev = _patches[i - 4], cur = _patches[i];
			if (cur < prev) asc = false;
			if (cur >= prev) desc = false;
			if (!asc && !desc) break;
		}
		if (asc) {
			for (let o = pStart; o < pEnd; o += 4) {
				const pos = _patches[o], val = _patches[o + 3];
				dst = _applyPatch(out, dst, src, pos, _patches[o + 1], _patches[o + 2], val);
				src = val === null ? pos + 1 : pos;
			}
		} else if (desc) {
			for (let o = pEnd - 4; o >= pStart; o -= 4) {
				const pos = _patches[o], val = _patches[o + 3];
				dst = _applyPatch(out, dst, src, pos, _patches[o + 1], _patches[o + 2], val);
				src = val === null ? pos + 1 : pos;
			}
		} else {
			const idx = new Array(count);
			for (let i = 0; i < count; i++) idx[i] = pStart + i * 4;
			idx.sort((a, b) => (_patches[a] - _patches[b]) || (a - b));
			for (let i = 0; i < count; i++) {
				const o = idx[i], pos = _patches[o], val = _patches[o + 3];
				dst = _applyPatch(out, dst, src, pos, _patches[o + 1], _patches[o + 2], val);
				src = val === null ? pos + 1 : pos;
			}
		}
	}
	if (_ep > src) {
		if ($Buffer) _eb.copy(out, dst, src, _ep);
		else out.set(_eb.subarray(src, _ep), dst);
	}
	_release(start, pStart, pExtraStart);
	if (!w) return new Encoded(out);
	return len ? w._push(_writeBytes, len, out) : w;
}

function _writeBytes(val, buf, pos) {
	buf.set(val, pos);
}

// What encode() returns when it got no writer. The bytes are complete, so `encode(m).finish()` only
// hands them over. For everything else it is a protobufjs Writer: the first use of its state (ldelim(),
// `len`, writing more fields) fills that state in.
function Encoded(bytes) {
	this._bytes = bytes;
	this._taken = false;
}
Encoded.prototype = Object.create(($Buffer ? $protobuf.BufferWriter : $Writer).prototype);
Encoded.prototype.finish = function finish() {
	const bytes = this._bytes;
	if (bytes === null) return $Writer.prototype.finish.call(this);
	if (this._taken) {
		const again = _alloc(_taLength.call(bytes));
		again.set(bytes);
		return again;
	}
	this._taken = true;
	return bytes;
};
for (const key of ["len", "head", "tail", "states"]) {
	Object.defineProperty(Encoded.prototype, key, {
		configurable: true,
		get() {
			_toWriter(this);
			return this[key];
		},
		set(value) {
			_toWriter(this);
			this[key] = value;
		}
	});
}

function _toWriter(encoded) {
	let bytes = encoded._bytes;
	const w = $Writer.create();
	if (bytes !== null) {
		const n = _taLength.call(bytes);
		if (n) {
			if (encoded._taken) {
				const copy = _alloc(n);
				copy.set(bytes);
				bytes = copy;
			}
			w._push(_writeBytes, n, bytes);
		}
	}
	encoded._bytes = null;
	for (const key of ["len", "head", "tail", "states"]) {
		Object.defineProperty(encoded, key, { value: w[key], enumerable: true, configurable: true, writable: true });
	}
}

// --- Encoding: values ---
// `_w*` write a bare value, `_e*` a field tag followed by its value.

// Writes an unsigned 32-bit varint at `p`, which must have room, and returns the position after it.
function _putV32(v, b, p) {
	while (v > 127) {
		b[p++] = (v & 127) | 128;
		v >>>= 7;
	}
	b[p++] = v;
	return p;
}

function _wV32(v) {
	if (_ep + 5 > _eb.length) _grow(_ep + 5);
	_ep = _putV32(v >>> 0, _eb, _ep);
}

function _wBits(lo, hi) {
	if (_ep + 10 > _eb.length) _grow(_ep + 10);
	const b = _eb;
	let p = _ep;
	while (hi) {
		b[p++] = (lo & 127) | 128;
		lo = ((lo >>> 7) | (hi << 25)) >>> 0;
		hi >>>= 7;
	}
	_ep = _putV32(lo, b, p);
}

function _wI32(v) {
	v |= 0;
	if (v >= 0) _wV32(v);
	else _wBits(v >>> 0, 0xffffffff);
}

// Splits a number, decimal string or Long into two unsigned 32-bit halves.
let _lo = 0;
let _hi = 0;
function _split(v) {
	if (typeof v === "string") v = $Long.fromString(v);
	if (typeof v !== "number") {
		// Both are read before they are stored.
		const lo = v.low >>> 0;
		_hi = v.high >>> 0;
		_lo = lo;
		return;
	}
	const negative = v < 0;
	if (negative) v = -v;
	_lo = v >>> 0;
	_hi = ((v - _lo) / 4294967296) >>> 0;
	if (negative) {
		_lo = (~_lo + 1) >>> 0;
		_hi = (_lo === 0 ? ~_hi + 1 : ~_hi) >>> 0;
	}
}

function _wV64(v) {
	_split(v);
	_wBits(_lo, _hi);
}

function _wS64(v) {
	_split(v);
	const sign = _hi >> 31;
	_wBits(((_lo << 1) ^ sign) >>> 0, (((_hi << 1) | (_lo >>> 31)) ^ sign) >>> 0);
}

// The fixed-size types convert the number before they use the buffer, like the others do.
function _wF32(v) {
	v >>>= 0;
	if (_ep + 4 > _eb.length) _grow(_ep + 4);
	const b = _eb;
	b[_ep++] = v & 255;
	b[_ep++] = (v >>> 8) & 255;
	b[_ep++] = (v >>> 16) & 255;
	b[_ep++] = v >>> 24;
}

function _wF64(v) {
	_split(v);
	const hi = _hi;
	_wF32(_lo);
	_wF32(hi);
}

function _wFloat(v) {
	v = +v;
	if (_ep + 4 > _eb.length) _grow(_ep + 4);
	$util.float.writeFloatLE(v, _eb, _ep);
	_ep += 4;
}

function _wDouble(v) {
	v = +v;
	if (_ep + 8 > _eb.length) _grow(_ep + 8);
	$util.float.writeDoubleLE(v, _eb, _ep);
	_ep += 8;
}

function _wBool(v) {
	if (_ep + 1 > _eb.length) _grow(_ep + 1);
	_eb[_ep++] = v ? 1 : 0;
}

// Every numeric type; strings, bytes and messages always follow a tag.
function _wNum(tc, v) {
	switch (tc) {
		case 0: _wDouble(v); return;
		case 1: _wFloat(v); return;
		case 2: case 15: _wI32(v); return;
		case 3: _wV32(v); return;
		case 4: _wV32((v << 1) ^ (v >> 31)); return;
		case 5: case 6: _wV64(v); return;
		case 7: _wS64(v); return;
		case 8: case 9: _wF32(v); return;
		case 10: case 11: _wF64(v); return;
		case 12: _wBool(v); return;
	}
}

function _eV32(tag, v) {
	v >>>= 0;
	if (_ep + 10 > _eb.length) _grow(_ep + 10);
	const b = _eb;
	let p = _ep;
	if (tag < 128) b[p++] = tag; else p = _putV32(tag, b, p);
	if (v < 128) b[p++] = v; else p = _putV32(v, b, p);
	_ep = p;
}

function _eI32(tag, v) {
	v |= 0;
	if (v >= 0) _eV32(tag, v);
	else {
		_wV32(tag);
		_wBits(v >>> 0, 0xffffffff);
	}
}

function _eBool(tag, v) {
	_eV32(tag, v ? 1 : 0);
}

function _eV64(tag, v) {
	if (typeof v === "number" && v >= 0 && v < 4294967296) _eV32(tag, v);
	else {
		_wV32(tag);
		_wV64(v);
	}
}

function _eStr(tag, s) {
	const n = s.length;
	if (typeof s !== "string" || n > 127) {
		_eLongStr(tag, s);
		return;
	}
	// Room for the tag, one length byte (two after the patch below) and the longest UTF-8 form.
	if (_ep + 7 + n * 3 > _eb.length) _grow(_ep + 7 + n * 3);
	const b = _eb;
	let p = _ep;
	if (tag < 128) b[p++] = tag; else p = _putV32(tag, b, p);
	const lp = p++;
	let i = 0;
	for (; i < n; i++) {
		const c = s.charCodeAt(i);
		if (c > 127) break;
		b[p++] = c;
	}
	if (i === n) {
		b[lp] = n;
		_ep = p;
		return;
	}
	for (; i < n; i++) {
		let c = s.charCodeAt(i);
		if (c < 128) b[p++] = c;
		else if (c < 2048) {
			b[p++] = (c >> 6) | 192;
			b[p++] = (c & 63) | 128;
		} else {
			if ((c & 0xf800) === 0xd800) {
				const next = c < 0xdc00 && i + 1 < n ? s.charCodeAt(i + 1) : 0;
				if ((next & 0xfc00) === 0xdc00) {
					i++;
					c = 65536 + ((c & 1023) << 10) + (next & 1023);
					b[p++] = (c >> 18) | 240;
					b[p++] = ((c >> 12) & 63) | 128;
					b[p++] = ((c >> 6) & 63) | 128;
					b[p++] = (c & 63) | 128;
					continue;
				}
				// Half of a surrogate pair, for example from cutting a text inside an emoji. protobufjs
				// writes U+FFFD for it from 40 characters on and the bare half below that.
				if (n >= 40 && $Buffer) c = 0xfffd;
			}
			b[p++] = (c >> 12) | 224;
			b[p++] = ((c >> 6) & 63) | 128;
			b[p++] = (c & 63) | 128;
		}
	}
	_ep = p;
	_close(lp, _patchExtra);
}

// The text protobufjs reads from something that is no string: with Buffer nothing but empty bytes, without it any list
// of characters.
function _textOf(s) {
	if ($Buffer) {
		if ($Buffer.byteLength(s) === 0) return "";
		throw TypeError("argument must be a string");
	}
	let text = "";
	for (let i = 0, n = s.length; i < n; i++) text += String.fromCharCode(s.charCodeAt(i));
	return text;
}

// Throws a TypeError for anything but a string, as Buffer.byteLength() does in protobufjs.
function _eLongStr(tag, s) {
	if (typeof s !== "string") s = _textOf(s);
	const len = $Buffer ? $Buffer.byteLength(s) : $util.utf8.length(s);
	_eV32(tag, len);
	if (len >= _DEFER_THRESHOLD) {
		if (_patches === null) _patches = [_ep, -2, len, s];
		else _patches.push(_ep, -2, len, s);
		_patchExtra += len;
		return;
	}
	if (_ep + len > _eb.length) _grow(_ep + len);
	if ($Buffer) _eb.utf8Write(s, _ep);
	else $util.utf8.write(s, _eb, _ep);
	_ep += len;
}

// The bytes of a field as a Uint8Array. Negative lengths are empty (matching fromObject), a length that doesn't fit is
// rejected, and other lists are copied. With `text`, a String object is base64 like a string.
const _taProto = Object.getPrototypeOf(Uint8Array.prototype);
const _taLength = Object.getOwnPropertyDescriptor(_taProto, "length").get;
const _taBuffer = Object.getOwnPropertyDescriptor(_taProto, "buffer").get;
const _taByteOffset = Object.getOwnPropertyDescriptor(_taProto, "byteOffset").get;
const _emptyBytes = new Uint8Array(0);
function _copyLarge(v, m) {
	let cap = 8192;
	let out = new Uint8Array(cap);
	let holes = 0;
	for (let i = 0; i < m;) {
		const end = cap < m ? cap : m;
		for (; i < end; i++) {
			const x = v[i];
			if (x !== undefined) out[i] = x;
			else if (!(i in v)) holes++;
		}
		if (holes * 2 > end) throw RangeError("invalid bytes length");
		if (end === m) return out;
		cap = cap * 2 < m ? cap * 2 : m;
		const next = new Uint8Array(cap);
		next.set(out);
		out = next;
	}
	return out;
}

function _bytesOf(v, text) {
	const n = Number(v.length);
	if (v instanceof Uint8Array) {
		const bl = _taLength.call(v);
		if (n >= 0 && bl >= n) {
			if (n === bl) return v;
			return n === 0 ? _emptyBytes : new Uint8Array(_taBuffer.call(v), _taByteOffset.call(v), n);
		}
		if (n < 0) return _emptyBytes;
		throw RangeError("invalid bytes length");
	}
	if (text && v instanceof String) return _fromBase64(String(v));
	if (!(n > 0)) return _emptyBytes;
	if (ArrayBuffer.isView(v)) {
		if (v instanceof DataView || typeof v.BYTES_PER_ELEMENT !== "number" || _taLength.call(v) < n) throw RangeError("invalid bytes length");
		const out = new Uint8Array(n);
		for (let i = 0; i < n; i++) out[i] = v[i];
		return out;
	}
	if (n > 0x7fffffff) throw RangeError("invalid bytes length");
	const m = n >>> 0;
	if (m > 0x10000) {
		if (Array.isArray(v) && !Array.prototype.includes.call(v, undefined)) {
			const out = new Uint8Array(m);
			out.set(v);
			return out;
		}
		return _copyLarge(v, m);
	}
	const out = new Uint8Array(m);
	for (let i = 0; i < m; i++) out[i] = v[i];
	return out;
}

function _copyBytes(v) {
	const isBuffer = $Buffer && $Buffer.isBuffer(v);
	const b = _bytesOf(v);
	const n = _taLength.call(b);
	const c = isBuffer ? $Buffer.allocUnsafe(n) : new Uint8Array(n);
	c.set(b);
	return c;
}

function _eByt(tag, v) {
	v = typeof v === "string" ? _fromBase64(v) : _bytesOf(v, true);
	const n = _taLength.call(v);
	if (n >= _DEFER_THRESHOLD) {
		_eV32(tag, n);
		if (_patches === null) _patches = [_ep, -1, n, v];
		else _patches.push(_ep, -1, n, v);
		_patchExtra += n;
		return;
	}
	if (_ep + 10 + n > _eb.length) _grow(_ep + 10 + n);
	const b = _eb;
	let p = _ep;
	if (tag < 128) b[p++] = tag; else p = _putV32(tag, b, p);
	if (n < 128) b[p++] = n; else p = _putV32(n, b, p);
	if (n) b.set(v, p);
	_ep = p + n;
}

function _fromBase64(s) {
	if ($Buffer) return $Buffer.from(s, "base64");
	const out = new Uint8Array($util.base64.length(s));
	$util.base64.decode(s, out, 0);
	return out;
}

// Writes a tag and reserves one byte for the length of what follows. Returns the position of that byte.
function _open(tag) {
	if (_ep + 6 > _eb.length) _grow(_ep + 6);
	_ep = _putV32(tag, _eb, _ep);
	return _ep++;
}

function _close(lp, pe) {
	const innerExtra = _patchExtra - pe;
	const len = _ep - lp - 1 + innerExtra;
	if (len < 128) {
		_eb[lp] = len;
		return;
	}
	const extra = len < 16384 ? 1 : len < 2097152 ? 2 : len < 268435456 ? 3 : 4;
	if (innerExtra === 0 && len < _DEFER_THRESHOLD) {
		if (_ep + extra > _eb.length) _grow(_ep + extra);
		_eb.copyWithin(lp + 1 + extra, lp + 1, _ep);
		_putV32(len, _eb, lp);
		_ep += extra;
		return;
	}
	if (_patches === null) _patches = [lp, len, extra, null];
	else _patches.push(lp, len, extra, null);
	_patchExtra += extra;
}

// One value that is not repeated. `f` names the class of a message.
function _encValue(tc, tag, v, f, depth) {
	switch (tc) {
		case 2: case 15: _eI32(tag, v); return;
		case 3: _eV32(tag, v); return;
		case 5: case 6: _eV64(tag, v); return;
		case 12: _eBool(tag, v); return;
		case 13: _eStr(tag, v); return;
		case 14: _eByt(tag, v); return;
		case 16: {
			const lp = _open(tag), pe = _patchExtra;
			_codec(f).enc(v, depth + 1);
			_close(lp, pe);
			return;
		}
		default: _wV32(tag); _wNum(tc, v);
	}
}

function _encField(f, v, depth) {
	const tc = f.tc;
	if (f.flags & PACKED) {
		if (!v.length) return;
		const lp = _open(f.tag), pe = _patchExtra;
		for (let i = 0; i < v.length; i++) _wNum(tc, v[i]);
		_close(lp, pe);
	} else if (f.flags & REPEATED) {
		for (let i = 0; i < v.length; i++) _encValue(tc, f.tag, v[i], f, depth);
	} else if (tc === 17) {
		const keys = Object.keys(v);
		for (let i = 0; i < keys.length; i++) {
			const lp = _open(f.tag), pe = _patchExtra;
			_encValue(f.keyType, 8 | _WIRE[f.keyType], keys[i], null, depth);
			_encValue(f.valueType, 16 | _WIRE[f.valueType], v[keys[i]], f, depth);
			_close(lp, pe);
		}
	} else _encValue(tc, f.tag, v, f, depth);
}

const _emptyFields = [];

// The fields `m` has as own properties, enumerable or not, in field-number order. Going by the keys of the message instead of
// by the fields of its type matters for types like Message, where one of more than a hundred is set.
function _fieldsOf(m, byName) {
	const keys = Object.getOwnPropertyNames(m);
	if (keys.length === 0) return _emptyFields;
	const found = [];
	let last = -1, sorted = true;
	for (let i = 0; i < keys.length; i++) {
		const f = byName[keys[i]];
		if (f === undefined) continue;
		if (f.order < last) sorted = false;
		last = f.order;
		found.push(f);
	}
	return sorted ? found : found.sort(_byOrder);
}

const _byOrder = (a, b) => a.order - b.order;
const _byIndex = (a, b) => a.index - b.index;

// --- Decoding: values ---
// All of them read at `p`, never past `end`, and leave the position after the value in `_rPos`.

let _rPos = 0;

function _oob(pos, need, end) {
	return RangeError("index out of range: " + pos + " + " + need + " > " + end);
}

// A 32-bit varint. More than 32 bits are cut off: a negative int32 takes ten bytes.
function _rV32(b, p, end) {
	// Up to four bytes, so nearly every tag, length and number, without a loop.
	if (end - p > 3) {
		let c = b[p], v = c & 127;
		if (c < 128) {
			_rPos = p + 1;
			return v;
		}
		c = b[p + 1];
		v |= (c & 127) << 7;
		if (c < 128) {
			_rPos = p + 2;
			return v;
		}
		c = b[p + 2];
		v |= (c & 127) << 14;
		if (c < 128) {
			_rPos = p + 3;
			return v;
		}
		c = b[p + 3];
		v |= (c & 127) << 21;
		if (c < 128) {
			_rPos = p + 4;
			return v;
		}
	}
	return _rV32Loop(b, p, end);
}

function _rV32Loop(b, p, end) {
	let v = 0;
	for (let shift = 0; shift < 35; shift += 7) {
		if (p >= end) throw _oob(p, 1, end);
		const c = b[p++];
		v |= (c & 127) << shift;
		if (c < 128) {
			_rPos = p;
			return v >>> 0;
		}
	}
	// protobufjs takes ten bytes for everything longer than five, without looking at the rest.
	if (p + 5 > end) throw _oob(end, 10, end);
	_rPos = p + 5;
	return v >>> 0;
}

function _rV64(b, p, end, unsigned) {
	let lo = 0, hi = 0, c = 0;
	// With at most four bytes left, protobufjs takes the fourth as the last one, whatever it is and even if it is
	// missing. The position is past `end` then, which only the outermost message accepts; see _past().
	const cut = end - p < 5;
	for (let shift = 0; shift < 28; shift += 7) {
		if (p >= end && shift < 21) throw _oob(p, 1, end);
		c = p < end ? b[p] : 0;
		p++;
		lo |= (c & 127) << shift;
		if (c < 128 || (cut && shift === 21)) {
			_rPos = p;
			return new $Long(lo, 0, unsigned);
		}
	}
	c = b[p++];
	lo |= (c & 127) << 28;
	hi = (c & 127) >> 4;
	for (let shift = 3; c > 127; shift += 7) {
		if (shift > 31) throw Error("invalid varint encoding");
		if (p >= end) throw _oob(p, 1, end);
		c = b[p++];
		hi |= (c & 127) << shift;
	}
	_rPos = p;
	return new $Long(lo, hi, unsigned);
}

// A value inside of a list, a map entry or a nested message must not end after it.
function _past(p, end) {
	if (p > end) throw _oob(end, p - end, end);
}

function _rS64(b, p, end) {
	const v = _rV64(b, p, end, false), sign = -(v.low & 1);
	return new $Long(((v.low >>> 1) | (v.high << 31)) ^ sign, (v.high >>> 1) ^ sign, false);
}

function _rF32(b, p, end) {
	if (p + 4 > end) throw _oob(p, 4, end);
	_rPos = p + 4;
	return (b[p] | (b[p + 1] << 8) | (b[p + 2] << 16) | (b[p + 3] << 24)) >>> 0;
}

function _rF64(b, p, end, unsigned) {
	const lo = _rF32(b, p, end) | 0, hi = _rF32(b, p + 4, end) | 0;
	return new $Long(lo, hi, unsigned);
}

// All bytes are read before the shared views are written.
const _f64 = new Float64Array(1), _f32 = new Float32Array(_f64.buffer), _u32 = new Uint32Array(_f64.buffer);
_f64[0] = 1;
const _high = _u32[1] ? 1 : 0;

function _rFloat(b, p, end) {
	_u32[0] = _rF32(b, p, end);
	return _f32[0];
}

function _rDouble(b, p, end) {
	if (p + 8 > end) throw _oob(p, 8, end);
	const lo = _rF32(b, p, end), hi = _rF32(b, p + 4, end);
	_u32[1 - _high] = lo;
	_u32[_high] = hi;
	return _f64[0];
}

// Reads a length and returns where the content ends; the content starts at `_rPos`.
function _rEnd(b, p, end) {
	const len = _rV32(b, p, end);
	if (_rPos + len > end) throw _oob(_rPos, len, end);
	return _rPos + len;
}

function _rBytes(b, p, end) {
	const e = _rEnd(b, p, end), start = _rPos;
	_rPos = e;
	// Never one shared empty buffer: callers own what they decode, and may transfer it.
	return start === e ? _alloc(0) : b.subarray(start, e);
}

function _rStr(b, p, end) {
	const len = _rV32(b, p, end), start = _rPos;
	let e = start + len;
	if (e > end) {
		// protobufjs cuts a string that runs past the end of a Buffer short and rejects it in a Uint8Array.
		if (b.utf8Slice === undefined) throw _oob(start, len, end);
		e = end;
	}
	_rPos = e;
	return _utf8(b, start, e);
}

// Not `fatal`: an exception for each damaged text would take far longer than reading it, and some environments do not
// have that option.
const _utf8Dec = typeof TextDecoder === "function" ? new TextDecoder("utf-8", { ignoreBOM: true }) : null;

// Matches @protobufjs/utf8.read for invalid UTF-8 without building a per-character ConsString/rope tree.
// The array is null while it is in use.
let _utf8Chunk = [];
function _utf8Compat(b, start, end) {
	let parts = null;
	const chunk = _utf8Chunk || [];
	_utf8Chunk = null;
	let n = 0;
	for (let i = start; i < end;) {
		const t = b[i++];
		if (t <= 0x7f) chunk[n++] = t;
		else if (t >= 0xc0 && t < 0xe0) {
			const c2 = ((t & 0x1f) << 6) | ((i < end ? b[i] : 0) & 0x3f);
			i++;
			chunk[n++] = c2 >= 0x80 ? c2 : 0xfffd;
		} else if (t >= 0xe0 && t < 0xf0) {
			const c3 = ((t & 0x0f) << 12) | (((i < end ? b[i] : 0) & 0x3f) << 6) | ((i + 1 < end ? b[i + 1] : 0) & 0x3f);
			i += 2;
			chunk[n++] = c3 >= 0x800 ? c3 : 0xfffd;
		} else if (t >= 0xf0) {
			let t2 =
				((t & 7) << 18) |
				(((i < end ? b[i] : 0) & 0x3f) << 12) |
				(((i + 1 < end ? b[i + 1] : 0) & 0x3f) << 6) |
				((i + 2 < end ? b[i + 2] : 0) & 0x3f);
			i += 3;
			if (t2 < 0x10000 || t2 > 0x10ffff) chunk[n++] = 0xfffd;
			else {
				t2 -= 0x10000;
				chunk[n++] = 0xd800 + (t2 >> 10);
				chunk[n++] = 0xdc00 + (t2 & 0x3ff);
			}
		}
		if (n >= 4094) {
			if (parts === null) parts = [];
			chunk.length = n;
			parts.push(String.fromCharCode.apply(null, chunk));
			n = 0;
		}
	}
	if (n) {
		chunk.length = n;
		const tail = String.fromCharCode.apply(null, chunk);
		chunk.length = 0;
		_utf8Chunk = chunk;
		return parts === null ? tail : (parts.push(tail), parts.join(""));
	}
	chunk.length = 0;
	_utf8Chunk = chunk;
	return parts === null ? "" : parts.join("");
}

function _utf8(b, start, end) {
	if (b.utf8Slice !== undefined) return b.utf8Slice(start, end);
	const len = end - start;
	if (len === 0) return "";
	if ($Buffer) {
		if (len <= 24 && b[start] < 128) {
			let i = start + 1;
			while (i < end && b[i] < 128) i++;
			if (i === end) return $Buffer.prototype.latin1Slice.call(b, start, end);
		}
		const s = $Buffer.prototype.utf8Slice.call(b, start, end);
		if (!s.includes("\ufffd")) return s;
	} else if (_utf8Dec !== null) {
		try {
			const s = _utf8Dec.decode(b.subarray(start, end));
			if (!s.includes("\ufffd")) return s;
		} catch {} // Shared memory, for example.
	}
	// Not a Buffer: protobufjs reads invalid UTF-8 differently there, so match it without building a rope string.
	return _utf8Compat(b, start, end);
}

function _rValue(tc, b, p, end) {
	switch (tc) {
		case 0: return _rDouble(b, p, end);
		case 1: return _rFloat(b, p, end);
		case 2: case 15: return _rV32(b, p, end) | 0;
		case 3: return _rV32(b, p, end);
		case 4: {
			const v = _rV32(b, p, end);
			return (v >>> 1) ^ -(v & 1);
		}
		case 5: return _rV64(b, p, end, false);
		case 6: return _rV64(b, p, end, true);
		case 7: return _rS64(b, p, end);
		case 8: return _rF32(b, p, end);
		case 9: return _rF32(b, p, end) | 0;
		case 10: return _rF64(b, p, end, true);
		case 11: return _rF64(b, p, end, false);
		case 12: return _rV32(b, p, end) !== 0;
		case 13: return _rStr(b, p, end);
		case 14: return _rBytes(b, p, end);
	}
}

// Skips a field of an unknown number and returns the position after it.
function _skip(b, p, end, wire, depth) {
	if (depth > $Reader.recursionLimit) throw Error("maximum nesting depth exceeded");
	if (wire === 0) {
		if (p < end && b[p] < 128) return p + 1;
		do {
			if (p >= end) throw _oob(p, 1, end);
		} while (b[p++] & 128);
		return p;
	}
	if (wire === 2) {
		if (p < end) {
			const c = b[p];
			if (c < 128) {
				const e = p + 1 + c;
				if (e <= end) return e;
			}
		}
		return _rEnd(b, p, end);
	}
	if (wire === 5) {
		if (p + 4 > end) throw _oob(p, 4, end);
		return p + 4;
	}
	if (wire === 1) {
		if (p + 8 > end) throw _oob(p, 8, end);
		return p + 8;
	}
	if (wire === 3) {
		for (;;) {
			if (p >= end) throw _oob(p, 1, end);
			const b0 = b[p], inner = b0 & 7;
			if (b0 < 128) p++;
			else if (p + 1 < end && b[p + 1] < 128) p += 2;
			else {
				_rV32(b, p, end);
				p = _rPos;
			}
			if (inner === 4) return p;
			p = _skip(b, p, end, inner, depth + 1);
		}
	}
	throw Error("invalid wire type " + wire + " at offset " + p);
}

// Reads one field into `m` and returns the position after it.
function _decField(m, byId, tag, b, p, end, depth) {
	const f = byId[tag >>> 3];
	if (f === undefined) return _skip(b, p, end, tag & 7, depth);
	return _decKnown(m, f, tag, b, p, end, depth);
}

function _decKnown(m, f, tag, b, p, end, depth) {
	const tc = f.tc;
	if (tc === 16) {
		const e = _rEnd(b, p, end), v = _codec(f).decode(b, _rPos, e, depth + 1);
		if (f.flags & REPEATED) m[f.name].push(v);
		else m[f.name] = v;
		return e;
	}
	if (tc === 17) return _decMapEntry(m[f.name], f, b, p, end, depth);
	if (!(f.flags & REPEATED)) m[f.name] = _rValue(tc, b, p, end);
	else if ((tag & 7) === 2 && tc !== 13 && tc !== 14) {
		// Packed or not, both forms are read, whichever the schema says.
		const e = _rEnd(b, p, end), values = m[f.name];
		for (p = _rPos; p < e; p = _rPos) values.push(_rValue(tc, b, p, e));
		_past(p, e);
		return e;
	} else m[f.name].push(_rValue(tc, b, p, end));
	return _rPos;
}

// What protobufjs gives a map entry that has a key but no value.
function _entryDefault(tc) {
	return tc === 12 ? false : tc === 13 ? "" : tc === 14 ? [] : tc === 16 ? null : 0;
}

function _decMapEntry(map, f, b, p, end, depth) {
	const e = _rEnd(b, p, end);
	p = _rPos;
	let key = _entryDefault(f.keyType);
	let value = _entryDefault(f.valueType);
	while (p < e) {
		const tag = _rV32(b, p, e);
		p = _rPos;
		if (tag >>> 3 === 1) {
			key = _rValue(f.keyType, b, p, e);
			p = _rPos;
		} else if (tag >>> 3 !== 2) p = _skip(b, p, e, tag & 7, depth);
		else if (f.valueType === 16) {
			const ve = _rEnd(b, p, e);
			value = _codec(f).decode(b, _rPos, ve, depth + 1);
			p = ve;
		} else {
			value = _rValue(f.valueType, b, p, e);
			p = _rPos;
		}
	}
	_past(p, e);
	// As in protobufjs, a 64-bit key becomes the eight characters of its hash.
	_setKey(map, typeof key === "object" ? $util.longToHash(key) : key, value);
	return e;
}

// A key named "__proto__" becomes an ordinary own property, never the prototype.
function _setKey(map, key, value) {
	if (key === "__proto__") Object.defineProperty(map, key, { enumerable: true, configurable: true, writable: true, value });
	else map[key] = value;
}

// decode() for everything but a plain `decode(bytes)`: with a length, from a protobufjs Reader or an array,
// or from a Buffer of another realm, which is no `Uint8Array` here.
function _decodeFrom(codec, r, l, e, depth, generic) {
	if (!(r instanceof $Reader)) r = $Reader.create(r);
	// From an array, protobufjs reads `bytes` fields as arrays.
	if (e !== undefined || Array.isArray(r.buf) || !_isStockReader(r)) return _decodeWith(generic(), r, l, e, depth);
	const end = _limit(r.pos, l, r.len);
	_rPos = 0;
	const m = codec.decode(r.buf, r.pos, end, depth);
	if (l !== undefined) _past(_rPos, end);
	r.pos = end;
	return m;
}

function _limit(pos, l, len) {
	const end = l === undefined ? len : pos + l;
	if (!(end >= pos && end <= len)) throw _oob(pos, l, len);
	return end;
}

// --- A Reader or Writer of the caller's own ---
// The code above works on the bytes themselves. A program can also pass an instance of its own subclass, or one
// with methods it replaced, to check or change values. Those methods have to be called for every field, in the
// order of protobufjs-cli's code. This is only for them: it is slower.

// The Reader and Writer methods, by type code.
const _METHOD = ["double", "float", "int32", "uint32", "sint32", "int64", "uint64", "sint64", "fixed32", "sfixed32", "fixed64", "sfixed64", "bool", "string", "bytes", "int32"];
const _ownKeys = o => Object.getOwnPropertyNames(o).length;
const _readerKeys = _ownKeys(new $Reader([])), _writerKeys = _ownKeys(new $Writer()), _encodedKeys = _ownKeys(new Encoded(null));

// Whether `r` is just as protobufjs creates it. An additional property may be a replaced method.
function _isStockReader(r) {
	const type = Object.getPrototypeOf(r);
	return (type === $protobuf.BufferReader.prototype || type === $Reader.prototype) && _ownKeys(r) === _readerKeys;
}

function _isStockWriter(w) {
	const type = Object.getPrototypeOf(w), keys = _ownKeys(w);
	// _toWriter() adds the properties of a Writer.
	if (type === Encoded.prototype) return keys === _encodedKeys || keys === _encodedKeys + _writerKeys;
	return (type === $protobuf.BufferWriter.prototype || type === $Writer.prototype) && keys === _writerKeys;
}

function _encodeWith(codec, m, w, depth) {
	if (depth > $util.recursionLimit) throw Error("max depth exceeded");
	// Without fields, protobufjs takes anything here, null included.
	if (codec.ordered.length === 0) return w;
	for (const f of codec.isPlain(m) ? _fieldsOf(m, codec.byName) : codec.ordered) {
		const { name, tc, tag, flags } = f, v = m[name];
		if (v == null || !(flags & REPEATED || hasOwn.call(m, name))) continue;
		if (flags & PACKED) {
			if (!v.length) continue;
			w.uint32(tag).fork();
			for (let i = 0; i < v.length; i++) w[_METHOD[tc]](v[i]);
			w.ldelim();
		} else if (flags & REPEATED) {
			for (let i = 0; i < v.length; i++) _encodeValueWith(f, tc, tag, v[i], w, depth);
		} else if (tc === 17) {
			for (const key of Object.keys(v)) {
				w.uint32(tag).fork().uint32(8 | _WIRE[f.keyType])[_METHOD[f.keyType]](key);
				_encodeValueWith(f, f.valueType, 16 | _WIRE[f.valueType], v[key], w, depth).ldelim();
			}
		} else _encodeValueWith(f, tc, tag, v, w, depth);
	}
	return w;
}

function _encodeValueWith(f, tc, tag, v, w, depth) {
	return tc === 16 ? _codec(f).Message.encode(v, w.uint32(tag).fork(), depth + 1).ldelim() : w.uint32(tag)[_METHOD[tc]](_valueFor(tc, v));
}

// A Writer reads bytes only in finish(), so it gets a copy. Base64 gets its padding: without it, the length that a plain
// Writer counts is no whole number.
function _valueFor(tc, v) {
	if (tc === 14) {
		if (v instanceof String) v = String(v);
		return typeof v !== "string" ? _copyBytes(v) : v.length & 3 ? v.padEnd((v.length + 3) & ~3, "=") : v;
	}
	return tc === 13 && typeof v === "object" && _isBinary(v) ? _textOf(v) : v;
}

// Whether Buffer.byteLength() takes an object.
function _isBinary(v) {
	if (!$Buffer) return false;
	try {
		$Buffer.byteLength(v);
		return true;
	} catch {
		return false;
	}
}

// `e` is the tag that ends a group.
function _decodeWith(codec, r, l, e, depth) {
	if (depth > $Reader.recursionLimit) throw Error("maximum nesting depth exceeded");
	const outer = r.len, end = l === undefined ? outer : r.pos + l;
	if (end > outer) throw RangeError("index out of range");
	if (l !== undefined) r.len = end;
	const m = new codec.Message();
	while (r.pos < end) {
		const tag = r.uint32();
		if (tag === e) break;
		const f = codec.byId[tag >>> 3];
		if (f === undefined) {
			r.skipType(tag & 7, depth);
			continue;
		}
		const { name, tc } = f;
		if (tc === 17) {
			let key = _entryDefault(f.keyType), value = _entryDefault(f.valueType);
			_eachWith(r, end, () => {
				const inner = r.uint32();
				if (inner >>> 3 === 1) key = r[_METHOD[f.keyType]]();
				else if (inner >>> 3 === 2) value = _decodeValueWith(f, f.valueType, r, depth);
				else r.skipType(inner & 7, depth);
			});
			_setKey(m[name], typeof key === "object" ? $util.longToHash(key) : key, value);
		} else if (!(f.flags & REPEATED)) m[name] = _decodeValueWith(f, tc, r, depth);
		else if ((tag & 7) === 2 && _WIRE[tc] !== 2) _eachWith(r, end, () => m[name].push(r[_METHOD[tc]]()));
		else m[name].push(_decodeValueWith(f, tc, r, depth));
	}
	if (l !== undefined) {
		if (r.pos !== end) throw RangeError("index out of range");
		r.len = outer;
	}
	return m;
}

// Reads a length and calls `read` until that many bytes are used up.
function _eachWith(r, end, read) {
	const inner = r.uint32() + r.pos;
	if (inner > r.len) throw RangeError("index out of range");
	r.len = inner;
	while (r.pos < inner) read();
	if (r.pos !== inner) throw RangeError("index out of range");
	r.len = end;
}

function _decodeValueWith(f, tc, r, depth) {
	return tc === 16 ? _codec(f).Message.decode(r, r.uint32(), undefined, depth + 1) : r[_METHOD[tc]]();
}

// --- Conversion from and to plain objects ---

// Base64 as protobufjs reads it. Buffer is many times faster, but skips what protobufjs rejects and stops at other
// places, so it only gets complete groups of four, with nothing but padding after the letters of the alphabet.
const _b64Bad = /[^A-Za-z0-9+/]/;
function _readBase64(s) {
	const len = s.length;
	if ($Buffer && (len & 3) === 0) {
		const end = s.search(_b64Bad);
		if (end === -1 || (len - end <= 2 && s.charCodeAt(end) === 61 && (end + 1 === len || s.charCodeAt(end + 1) === 61))) {
			const out = _alloc((len >> 2) * 3 - (end === -1 ? 0 : len - end));
			out.write(s, "base64");
			return out;
		}
		if (s.charCodeAt(end) !== 61) throw Error("invalid encoding");
	}
	const out = _alloc($util.base64.length(s));
	const length = $util.base64.decode(s, out, 0);
	return length < out.length ? out.subarray(0, length) : out;
}

function _toBase64(v) {
	v = _bytesOf(v);
	const n = _taLength.call(v);
	return $Buffer ? $Buffer.from(_taBuffer.call(v), _taByteOffset.call(v), n).toString("base64") : $util.base64.encode(v, 0, n);
}

function longToString(value, unsigned) {
	if (typeof value === "string") return value;
	if (typeof value === "number") return String(value);
	if (value && typeof value.low === "number" && typeof value.high === "number") return _toBigInt(value, !unsigned && value.high < 0).toString();
	return String(value);
}

function longToNumber(value, unsigned) {
	if (typeof value === "number") return value;
	if (typeof value === "string") return Number(value);
	if (value && typeof value.low === "number" && typeof value.high === "number") return Number(_toBigInt(value, !unsigned && value.high < 0));
	return Number(value);
}

// BigInt is native and much faster than the division loops of Long.
function _toBigInt(value, negative) {
	const bits = (BigInt(value.high >>> 0) << 32n) | BigInt(value.low >>> 0);
	return negative ? bits - (1n << 64n) : bits;
}

function _expected(owner, f, what) {
	return TypeError("." + owner + "." + f.name + ": " + what + " expected");
}

function _fromBytes(v) {
	return typeof v === "string" ? _readBase64(v) : v.length >= 0 ? v : undefined;
}

function _toBytes(v, o) {
	return o.bytes === String ? _toBase64(v) : o.bytes === Array ? Array.prototype.slice.call(v) : v;
}

function _fromEnum(values, v, fallback) {
	// protobufjs-cli compares with known values, which turns -0 into 0 where that is one.
	if (typeof v === "number") return v === 0 && 1 / v < 0 && values[0] !== undefined ? 0 : v;
	if (typeof v === "string" && hasOwn.call(values, v)) return values[v];
	// An unknown name leaves a single field unset and takes the first value in a repeated field.
	return fallback;
}

// Stored timestamps arrive as decimal strings. Up to 15 digits fit exactly in a Number.
// Delegate signs, longer values and non-decimal input to Long for its full parsing semantics.
function _fromLong(v, unsigned) {
	if (typeof v === "number") return $Long.fromNumber(v, unsigned);
	if (typeof v === "string" && v.length > 0 && v.length <= 15 && !/[^0-9]/.test(v)) return $Long.fromNumber(+v, unsigned);
	return $Long.fromValue(v, unsigned);
}

function _toLong(v, o, unsigned) {
	if (o.longs === String) return longToString(v, unsigned);
	if (o.longs === Number) return longToNumber(v, unsigned);
	if (o.longs === BigInt) return typeof v === "number" ? BigInt(v) : _toBigInt(v, !unsigned && v.high >>> 31 === 1);
	return v;
}

// Returns undefined for a value that leaves the field unset. `owner` names the message in errors.
function _fromPlain(f, tc, v, depth, owner) {
	switch (tc) {
		case 0: case 1: return Number(v);
		case 2: case 4: case 9: return v | 0;
		case 3: case 8: return v >>> 0;
		case 5: case 7: case 11: return $Long.fromValue(v, false);
		case 6: case 10: return $Long.fromValue(v, true);
		case 12: return Boolean(v);
		case 13: return String(v);
		case 14: return _fromBytes(v);
		case 15: return _fromEnum(_enum(f), v, f.flags & REPEATED ? f.first : undefined);
		case 16:
			if (!$util.isObject(v)) throw _expected(owner, f, "object");
			// By way of the class, where a program may have put a function of its own.
			return _codec(f).Message.fromObject(v, depth + 1);
	}
}

function _toPlain(f, tc, v, o, depth) {
	switch (tc) {
		case 0: case 1: return o.json && !isFinite(v) ? String(v) : v;
		case 5: case 6: case 7: case 10: case 11: return _toLong(v, o, tc === 6 || tc === 10);
		case 14: return _toBytes(v, o);
		case 15: return o.enums === String ? _enum(f)[v] ?? v : v;
		case 16: return _codec(f).Message.toObject(v, o, depth + 1);
	}
	return v;
}

function _fromAt(m, codec, idx, v, depth) {
	_fromField(m, codec.g().fields[idx], v, depth, codec.owner);
}

function _toAt(d, codec, idx, v, o, depth) {
	_toField(d, codec.g().fields[idx], v, o, depth);
}

// Sets the field `f` of the message `m` from `v`, which is not null.
function _fromField(m, f, v, depth, owner) {
	if (f.flags & REPEATED) {
		if (v) m[f.name] = _fromList(f, v, depth, owner);
	} else if (f.tc === 17) {
		if (v) m[f.name] = _fromMap(f, v, depth, owner);
	} else {
		const value = _fromPlain(f, f.tc, v, depth, owner);
		if (value !== undefined) m[f.name] = value;
	}
}

function _fromList(f, v, depth, owner) {
	if (!Array.isArray(v)) throw _expected(owner, f, "array");
	const list = [];
	for (let i = 0; i < v.length; i++) {
		const item = _fromPlain(f, f.tc, v[i], depth, owner);
		if (item !== undefined) list[i] = item;
	}
	return list;
}

function _fromMap(f, v, depth, owner) {
	if (!$util.isObject(v)) throw _expected(owner, f, "object");
	const map = {};
	for (const key of Object.keys(v)) {
		const value = _fromPlain(f, f.valueType, v[key], depth, owner);
		// protobufjs adds the key "__proto__" before it looks at the value.
		if (value !== undefined || key === "__proto__") _setKey(map, key, value);
	}
	return map;
}

// Sets the key of the field `f` in the plain object `d` from `v`, which is not null.
function _toField(d, f, v, o, depth) {
	if (f.flags & REPEATED) {
		if (v.length) d[f.name] = _toList(f, v, o, depth);
	} else if (f.tc === 17) {
		if (Object.keys(v).length) d[f.name] = _toMap(f, v, o, depth);
	} else {
		d[f.name] = _toPlain(f, f.tc, v, o, depth);
		if (o.oneofs && f.oneof) d[f.oneof] = f.name;
	}
}

function _toList(f, v, o, depth) {
	const list = [];
	for (let i = 0; i < v.length; i++) list[i] = _toPlain(f, f.tc, v[i], o, depth);
	return list;
}

function _toMap(f, v, o, depth) {
	const map = {};
	for (const key of Object.keys(v)) _setKey(map, key, _toPlain(f, f.valueType, v[key], o, depth));
	return map;
}

// The value a field has on the prototype, so what reading an unset field gives.
function _default({ tc, flags, first }) {
	if (flags & REPEATED) return $util.emptyArray;
	if (tc === 17) return $util.emptyObject;
	if (flags & (OPTIONAL | ONEOF)) return null;
	switch (tc) {
		// Never a shared one: toObject() gives it to the caller, who may change it.
		case 5: case 7: case 11: return new $Long(0, 0, false);
		case 6: case 10: return new $Long(0, 0, true);
		case 12: return false;
		case 13: return "";
		case 14: return $util.newBuffer([]);
		case 15: return first;
		case 16: return null;
		default: return 0;
	}
}

// --- Building classes and enums ---

function $E(pairs) {
	const byId = {}, values = Object.create(byId);
	for (let i = 0; i < pairs.length; i += 2) {
		values[pairs[i]] = pairs[i + 1];
		// Of several names for one number, the first is the one the number turns into.
		if (!hasOwn.call(byId, pairs[i + 1])) byId[pairs[i + 1]] = pairs[i];
	}
	_types.push(values);
	return values;
}

// In declaration order: enums and message codec factories. Index zero means no reference. Fields find the type they
// refer to here and not in `protobufjs.roots`, where another copy of these bindings may have put its own.
const _types = [null];

function _enum(f) {
	return f.type || (f.type = _types[f.ref]);
}

function _codec(f) {
	return f.type || (f.type = _types[f.ref]());
}

// protobufjs gives every `optional` field a oneof of its own, named after the field: reading it gives that
// name while the field is set. Messages share the accessors of fields with the same name.
const _optional = new Map();
function _optionalOneof(name) {
	let accessors = _optional.get(name);
	if (accessors === undefined) {
		accessors = {
			get() {
				return hasOwn.call(this, name) && this[name] != null ? name : undefined;
			},
			set(value) {
				if (value !== name) delete this[name];
			}
		};
		_optional.set(name, accessors);
	}
	return accessors;
}

// The field list of a message as codegen.mjs writes it, in schema order: "number name code flags" for each
// field, separated by commas. After that follow, where there are any, the map key type | value type << 8 or
// the first value of an enum, and the index of the type. One string takes much less memory than arrays.
function _parseFields(list) {
	if (list === "") return [];
	return list.split(",").map((field, index) => {
		const [id, name, code, flags, extra = 0, ref = 0] = field.split(" ");
		return { id: +id, name, tc: +code, flags: +flags, first: +extra, ref: +ref, index };
	});
}

const _toJSON = function toJSON() {
	return this.constructor.toObject(this, $util.toJSONOptions);
};

// Builds a message class. `oneofs` has the names and fields of its oneofs, unless all of them belong to
// `optional` fields. `specialized` replaces parts of the codec of the most used types with generated code.
function $M(fullName, list, oneofs, specialized) {
	let tables;
	const generic = () => tables || (tables = _buildCodec(Message, fullName, _parseFields(list), oneofs));

	// A computed key names the function. Redefining `name` would cost about 1 KB for each class.
	const name = fullName.slice(fullName.lastIndexOf(".") + 1);
	const { [name]: Message } = {
		[name]: function (p) {
			const containers = generic().containers;
			for (let i = 0; i < containers.length; i++) this[containers[i].name] = containers[i].tc === 17 ? {} : [];
			if (p) {
				for (let keys = Object.keys(p), i = 0; i < keys.length; ++i) {
					if (p[keys[i]] != null && keys[i] !== "__proto__") this[keys[i]] = p[keys[i]];
				}
			}
		}
	};

	if (specialized) {
		specialized.New.prototype = Message.prototype;
		specialized.Message = Message;
		specialized.g = generic;
		specialized.owner = fullName;
	}
	const use = specialized ? () => specialized : generic;
	_types.push(use);

	const fields = _parseFields(list), prototype = Message.prototype;
	for (const f of fields) prototype[f.name] = _default(f);
	if (oneofs) {
		for (const name in oneofs) {
			Object.defineProperty(prototype, name, { get: $util.oneOfGetter(oneofs[name]), set: $util.oneOfSetter(oneofs[name]) });
		}
	} else {
		for (const f of fields) if (f.flags & OPTIONAL) Object.defineProperty(prototype, "_" + f.name, _optionalOneof(f.name));
	}
	prototype.toJSON = _toJSON;

	Message.create = function create(properties) {
		return new Message(properties);
	};

	Message.encode = function encode(m, w, q) {
		if (w && !_isStockWriter(w)) return _encodeWith(generic(), m, w, q === undefined ? 0 : q);
		const start = _ep, pStart = _patches === null ? 0 : _patches.length, pExtraStart = _patchExtra;
		try {
			use().enc(m, q === undefined ? 0 : q);
			return _finishEncode(start, pStart, pExtraStart, w);
		} catch (err) {
			_release(start, pStart, pExtraStart);
			throw err;
		}
	};

	Message.decode = function decode(r, l, e, n) {
		if (n === undefined) n = 0;
		// Like encode(), it can be called while another one runs.
		const pos = _rPos;
		let m;
		try {
			m = l === undefined && r instanceof Uint8Array ? use().decode(r, 0, r.length, n) : _decodeFrom(use(), r, l, e, n, generic);
		} catch (err) {
			_rPos = pos;
			throw err;
		}
		_rPos = pos;
		return m;
	};

	// Without fields, protobufjs takes anything here.
	Message.fromObject = specialized?.fromObject || (fields.length ? function fromObject(d, n) {
		return generic().fromObject(d, n);
	} : function fromObject(d, n) {
		return d instanceof Message ? d : new Message();
	});

	Message.toObject = specialized?.toObject || (fields.length ? function toObject(m, o, q) {
		return generic().toObject(m, o, q);
	} : function toObject() {
		return {};
	});

	Message.getTypeUrl = function getTypeUrl(typeUrlPrefix) {
		return (typeUrlPrefix === undefined ? "type.googleapis.com" : typeUrlPrefix) + "/" + fullName;
	};

	return Message;
}

const _emptyOpts = Object.freeze({});

// How this module encodes, decodes and converts messages of one class, nested ones included.
function _buildCodec(Message, fullName, parsed, oneofs) {
	const byName = Object.create(null);
	let maxId = 0;
	for (let i = 0; i < parsed.length; i++) if (parsed[i].id > maxId) maxId = parsed[i].id;
	const byId = maxId <= 512 ? new Array(maxId + 1) : Object.create(null);
	let oneofOf = null;
	if (oneofs) {
		oneofOf = Object.create(null);
		for (const name in oneofs) for (const field of oneofs[name]) oneofOf[field] = name;
	}
	const fields = parsed.map(({ id, name, tc, flags, first, ref, index }) => {
		const tag = ((id << 3) | (flags & PACKED ? 2 : _WIRE[tc])) >>> 0;
		const oneof = flags & OPTIONAL ? "_" + name : (flags & ONEOF && oneofOf) ? oneofOf[name] : null;
		return (byName[name] = byId[id] = { id, name, tc, flags, tag, ref, index, order: 0, type: null, first, keyType: first & 255, valueType: first >> 8, oneof });
	});
	const ordered = [...fields].sort((a, b) => a.id - b.id);
	ordered.forEach((f, i) => (f.order = i));
	const inOrder = fields.every(f => f.order === f.index);
	const lists = fields.filter(f => f.flags & REPEATED).map(f => f.name);
	const maps = fields.filter(f => f.tc === 17).map(f => f.name);
	const defaults = ordered.filter(f => !(f.flags & (REPEATED | OPTIONAL | ONEOF) || f.tc === 17));

	const containers = fields.filter(f => f.flags & REPEATED || f.tc === 17);
	const New = containers.length === 0
		? function () {}
		: function () {
			for (let i = 0; i < containers.length; i++) this[containers[i].name] = containers[i].tc === 17 ? {} : [];
		};
	New.prototype = Message.prototype;
	// Whether `m` inherits nothing but the defaults of its class.
	const isPlain = containers.length === 0
		? m => {
			const proto = Object.getPrototypeOf(m);
			return proto === Message.prototype || proto === Object.prototype;
		}
		: m => {
			const proto = Object.getPrototypeOf(m);
			if (proto !== Message.prototype) return proto === Object.prototype;
			for (let i = 0; i < containers.length; i++) {
				if (proto[containers[i].name] !== (containers[i].tc === 17 ? $util.emptyObject : $util.emptyArray)) return false;
			}
			return true;
		};

	const codec = {
		Message,
		isPlain,
		containers,
		ordered,
		byId,
		byName,
		fields,
		// Writes the fields of `m` into the scratch buffer.
		enc(m, depth) {
			if (depth > $util.recursionLimit) throw Error("max depth exceeded");
			// Without fields, protobufjs takes anything here, null included.
			if (fields.length === 0) return;
			// Lists are also written when `m` inherits them, other fields only when they are its own.
			const given = lists.length === 0 || isPlain(m) ? _fieldsOf(m, byName) : ordered;
			for (let i = 0; i < given.length; i++) {
				const f = given[i], v = m[f.name];
				if (v != null && (given !== ordered || f.flags & REPEATED || hasOwn.call(m, f.name))) _encField(f, v, depth);
			}
		},
		// Reads a message from b[p..end].
		decode(b, p, end, depth) {
			if (depth > $Reader.recursionLimit) throw Error("maximum nesting depth exceeded");
			const m = new New();
			while (p < end) {
				let tag = b[p];
				if (tag < 128) p++;
				else if (p + 1 < end && b[p + 1] < 128) {
					tag = (tag & 127) | (b[p + 1] << 7);
					p += 2;
				} else {
					tag = _rV32(b, p, end);
					p = _rPos;
				}
				const f = byId[tag >>> 3];
				p = f === undefined ? _skip(b, p, end, tag & 7, depth) : _decKnown(m, f, tag, b, p, end, depth);
			}
			if (depth > 0) _past(p, end);
			return m;
		},
		// Sets the keys of the plain object `d` from the message `m`, in field-number order.
		to(d, m, o, depth) {
			const given = isPlain(m) ? _fieldsOf(m, byName) : ordered;
			for (let i = 0; i < given.length; i++) {
				const f = given[i], v = m[f.name];
				if (v == null || (given === ordered && !(f.flags & REPEATED || f.tc === 17 || hasOwn.call(m, f.name)))) continue;
				_toField(d, f, v, o, depth);
			}
		},
		fromObject,
		toObject
	};

	function fromObject(d, n) {
		if (d instanceof Message) return d;
		if (!$util.isObject(d)) throw TypeError("." + fullName + ": object expected");
		if (n === undefined) n = 0;
		if (n > $util.recursionLimit) throw Error("maximum nesting depth exceeded");
		const m = new New();
		// In schema order whatever the order in `d`: callers rely on Object.keys() of the result. Going by the fields also
		// avoids a look at every unknown key.
		for (let i = 0; i < fields.length; i++) {
			const f = fields[i], v = d[f.name];
			if (v != null) _fromField(m, f, v, n, fullName);
		}
		return m;
	}

	function toObject(m, o, q) {
		if (!o) o = _emptyOpts;
		if (q === undefined) q = 0;
		if (q > $util.recursionLimit) throw Error("max depth exceeded");
		const d = {};
		if ((o.arrays || o.defaults) && lists.length) for (let i = 0; i < lists.length; i++) d[lists[i]] = [];
		if ((o.objects || o.defaults) && maps.length) for (let i = 0; i < maps.length; i++) d[maps[i]] = {};
		if (o.defaults && defaults.length) {
			for (let i = 0; i < defaults.length; i++) {
				const f = defaults[i];
				d[f.name] = f.tc === 16 ? null : f.tc === 14 && o.bytes === Array ? [] : _toPlain(f, f.tc, _default(f), o, q);
			}
		}
		codec.to(d, m, o, q);
		return d;
	}

	return codec;
}
