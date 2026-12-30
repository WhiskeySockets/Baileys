// Post-processes the pbjs static-module output (index.js):
// - imports protobufjs/minimal as a default import with an explicit .js path, so it loads as ESM;
// - wires `long` into protobufjs, whose optional CommonJS lookup leaves Long unset under ESM;
// - replaces Long-to-string/number conversions in toObject with faster BigInt-based helpers.
//
//   node scripts/fix-imports.mjs [path/to/index.js]   (default: ../index.js)

import { readFileSync, writeFileSync } from 'fs';
import { dirname, join, resolve } from 'path';
import { exit } from 'process';
import { fileURLToPath } from 'url';

const filePath = process.argv[2] ? resolve(process.argv[2]) : join(dirname(fileURLToPath(import.meta.url)), '..', 'index.js')

try {
  let content = readFileSync(filePath, 'utf8')

  content = content.replace(/import \* as (\$protobuf) from/g, 'import $1 from')
  content = content.replace(/(['"])protobufjs\/minimal(['"])/g, '$1protobufjs/minimal.js$2')

  const protobufImport = 'import $protobuf from "protobufjs/minimal.js";'
  if (!content.includes('import Long from "long";')) {
    if (!content.includes(protobufImport)) {
      throw new Error('Unable to configure Long: protobuf import not found')
    }

    // protobufjs' optional CommonJS lookup can leave Long unset under ESM.
    content = content.replace(
      protobufImport,
      `${protobufImport}\nimport Long from "long";\n\nif (!$protobuf.util.Long) {\n    $protobuf.util.Long = Long;\n    $protobuf.configure();\n}`
    )
  }

  const marker = 'const $root = $protobuf.roots["default"] || ($protobuf.roots["default"] = {});\n\n'
  const longToStringHelper =
    'function longToString(value, unsigned) {\n' +
    '\tif (typeof value === "string") {\n' +
    '\t\treturn value;\n' +
    '\t}\n' +
    '\tif (typeof value === "number") {\n' +
    '\t\treturn String(value);\n' +
    '\t}\n' +
    '\t// Fast path: convert Long {low, high} directly via native BigInt\n' +
    '\t// BigInt.toString() is a native C++ operation, much faster than Long\'s pure JS division loops\n' +
    '\tif (value && typeof value.low === "number" && typeof value.high === "number") {\n' +
    '\t\tconst lo = BigInt(value.low >>> 0);\n' +
    '\t\tconst hi = BigInt(value.high >>> 0);\n' +
    '\t\tconst combined = (hi << 32n) | lo;\n' +
    '\t\tif (!unsigned && value.high < 0) {\n' +
    '\t\t\treturn (combined - (1n << 64n)).toString();\n' +
    '\t\t}\n' +
    '\t\treturn combined.toString();\n' +
    '\t}\n' +
    '\treturn String(value);\n' +
    '}\n\n'
  const longToNumberHelper =
    'function longToNumber(value, unsigned) {\n' +
    '\tif (typeof value === "number") {\n' +
    '\t\treturn value;\n' +
    '\t}\n' +
    '\tif (typeof value === "string") {\n' +
    '\t\treturn Number(value);\n' +
    '\t}\n' +
    '\t// Fast path: convert Long {low, high} directly via native BigInt\n' +
    '\tif (value && typeof value.low === "number" && typeof value.high === "number") {\n' +
    '\t\tconst lo = BigInt(value.low >>> 0);\n' +
    '\t\tconst hi = BigInt(value.high >>> 0);\n' +
    '\t\tconst combined = (hi << 32n) | lo;\n' +
    '\t\tif (!unsigned && value.high < 0) {\n' +
    '\t\t\treturn Number(combined - (1n << 64n));\n' +
    '\t\t}\n' +
    '\t\treturn Number(combined);\n' +
    '\t}\n' +
    '\treturn Number(value);\n' +
    '}\n\n'

  if (!content.includes('function longToString(')) {
    const markerIndex = content.indexOf(marker)
    if (markerIndex === -1) {
      throw new Error('Unable to inject Long helpers: marker not found in WAProto index output')
    }

    content = content.replace(marker, `${marker}${longToStringHelper}${longToNumberHelper}`)
  } else {
    const longToStringRegex = /function longToString\(value, unsigned\) {\n[\s\S]*?\n}\n\n/
    const longToNumberRegex = /function longToNumber\(value, unsigned\) {\n[\s\S]*?\n}\n\n/

    if (!longToStringRegex.test(content) || !longToNumberRegex.test(content)) {
      throw new Error('Unable to update Long helpers: existing definitions not found')
    }

    content = content.replace(longToStringRegex, longToStringHelper)
    content = content.replace(longToNumberRegex, longToNumberHelper)
  }

  const longPattern = /([ \t]+d\.(\w+) = )o\.longs === String \? \$util\.Long\.prototype\.toString\.call\(m\.\2\) : o\.longs === Number \? new \$util\.LongBits\(m\.\2\.low >>> 0, m\.\2\.high >>> 0\)\.toNumber\((true)?\) : m\.\2;/g
  content = content.replace(longPattern, (_match, prefix, field, unsignedFlag) => {
    const unsignedArg = unsignedFlag ? ', true' : ''
    return `${prefix}o.longs === String ? longToString(m.${field}${unsignedArg}) : o.longs === Number ? longToNumber(m.${field}${unsignedArg}) : m.${field};`
  })

  writeFileSync(filePath, content, 'utf8')
  console.log(`✅ Fixed imports in ${filePath}`)
} catch (error) {
  console.error(`❌ Error fixing imports: ${error.message}`)
  exit(1)
}
