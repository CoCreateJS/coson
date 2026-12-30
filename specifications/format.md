
# CoSON Format Specification

CoCreate Object Serialization Notation

## 1. Overview

CoSON is a binary-framed object serialization format designed to preserve structured data, native JavaScript types, and raw binary content.

The format combines:

- Native JSON structured representation.
- Inline type operators.
- Raw binary sections.
- Optional reconstruction indexing.
- Byte-oriented binary reconstruction.

The public `operators` option independently controls native-value/operator conversion. Operator processing, binary framing, and native reconstruction are separate concerns: a frame can carry raw binary sections while a decoded value preserves its operator representation.

Ordinary JSON-compatible values retain their natural representation. Extended types are represented using reserved strings and inline operator objects.

Binary content is stored independently of the structured representation without Base64 encoding or numeric-array conversion.

The format is independent of the underlying transport, runtime, and storage medium.

## 2. Binary Envelope

A CoSON payload is represented as a contiguous sequence of bytes.

The envelope consists of:

| Section | Encoding |
|---|---|
| Magic | 3 bytes |
| Format version | 1 byte |
| Feature flags | 1 byte |
| Structured length | Unsigned variable integer |
| Binary section count | Unsigned variable integer |
| Reconstruction index length | Optional unsigned variable integer |
| Reconstruction index | Optional UTF-8 JSON |
| Structured representation | UTF-8 JSON |
| Binary sections | Raw binary frames |

The reconstruction index length and reconstruction index are present only when the reconstruction index flag is enabled.

### 2.1 Magic and Version

The first three bytes identify the format:

    53 42 43

The fourth byte identifies the wire format version.

Currently defined versions:

| Version | Description |
|---|---|
| 3 | Unindexed structured representation; legacy binary references when sections exist |
| 4 | Optional indexed reconstruction; legacy binary references when sections exist |
| 5 | Normalized numeric binary references and binary sections, optional indexed reconstruction |

Wire format versions are independent of package release versions.

### 2.2 Feature Flags

Feature flags are represented by a single byte.

| Bit | Value | Description |
|---|---:|---|
| 0 | 1 | Extended type operators are present |
| 1 | 2 | Reconstruction index is present |

All other bits are reserved.

The reconstruction index flag requires the extended type operator flag.

Version 3 supports only the extended type operator flag.

Versions 4 and 5 support both flags.

Decoders must reject unsupported feature flags.

### 2.3 Variable Integers

Lengths and section counts use unsigned base-128 variable integer encoding.

Each byte contains seven value bits and one continuation bit.

The most significant bit indicates whether another byte follows.

Values must:

- Be non-negative.
- Use canonical encoding.
- Remain within the JavaScript safe integer range.

Decoders must reject truncated, overflowing, and noncanonical variable integers.

## 3. Structured Representation

The structured section contains UTF-8 encoded JSON.

Standard JSON-compatible values are represented without additional type metadata.

Supported ordinary values include:

- Strings.
- Finite numbers other than negative zero.
- Booleans.
- Null.
- Arrays.
- Plain objects.

Object properties use string keys.

Extended values are represented using reserved strings or single-key operator objects.

## 4. Reserved Strings

Extended values that require no additional arguments use reserved strings.

| JavaScript value | Structured representation |
|---|---|
| undefined | "$undefined" |
| NaN | "$nan" |
| Infinity | "$infinity" |
| -Infinity | "$negativeInfinity" |

A literal string matching a reserved string must be escaped using the `$string` operator.

Example:

    {
        "$string": "$undefined"
    }

This distinguishes the literal string "$undefined" from the JavaScript undefined value.

## 5. Type Operators

Parameterized extended values are represented as objects containing exactly one reserved operator key.

| Operator | Argument |
|---|---|
| $number | Special number identifier |
| $bigint | Decimal integer string |
| $date | Unix timestamp in milliseconds or null |
| $regexp | Source, flags, and lastIndex |
| $map | Array of key/value pairs |
| $set | Array of values |
| $binary | Binary section index |
| $string | Escaped reserved string |
| $literal | Escaped object entries |

Operators may contain additional encoded values where applicable.

### 5.1 Negative Zero

Negative zero is represented as:

    {
        "$number": "-0"
    }

### 5.2 BigInt

BigInt values use decimal strings.

    {
        "$bigint": "12345678901234567890"
    }

### 5.3 Date

Date values use Unix timestamps in milliseconds.

    {
        "$date": 1735689600000
    }

Invalid dates are represented using null.

    {
        "$date": null
    }

### 5.4 RegExp

Regular expressions preserve their source, flags, and lastIndex.

    {
        "$regexp": ["example", "gi", 0]
    }

The lastIndex value may itself contain an encoded value.

### 5.5 Map

Maps are represented as ordered arrays of key/value pairs.

    {
        "$map": [
            ["name", "CoCreate"],
            ["active", true]
        ]
    }

Both keys and values may contain extended types.

Map insertion order is preserved.

### 5.6 Set

Sets are represented as ordered arrays of values.

    {
        "$set": [1, 2, 3]
    }

Set values may contain extended types.

Set insertion order is preserved.

### 5.7 Literal Objects

An ordinary object containing exactly one reserved operator key must be escaped to prevent ambiguity.

Original object:

    {
        "$date": 123
    }

Encoded representation:

    {
        "$literal": [
            ["$date", 123]
        ]
    }

The decoder restores the original object without interpreting its key as an operator.

## 6. Binary Representation

Version 5 wire references are single-key objects: `{ "$binary": 0 }`. The argument is a zero-based section index. Versions 3 and 4 require legacy two-element references: `[index, typeId]`. The type ID must be an integer from 0 through 14; it is validated but does not select a constructor. Unversioned segmented inputs accept either form. Version 5 requires at least one binary section. Binary constructors and file metadata are not encoded. All binary reconstruction returns Uint8Array.

Each packed section contains a variable integer byte length, one padding-length byte, padding, and raw bytes. New sections use zero padding; existing frames with valid padding remain readable. Bytes retain their original order. Views may retain the backing frame; copy for independent ownership.

## 7. Reconstruction Index

The reconstruction index is an optional section containing the locations of encoded extended values.

It allows the decoder to reconstruct values directly without discovering operators through a complete structured traversal.

The index is generated during encoding.

Its presence is indicated by the reconstruction index feature flag.

### 7.1 Index Structure

The index contains two arrays:

1. Full reconstruction entries.
2. Binary-only reconstruction entries.

Each entry contains:

- An array of path segments.
- The corresponding operator identifier.

Example:

    [
        [
            [["created"], "$date"],
            [["user", "avatar"], "$binary"]
        ],
        [
            [["user", "avatar"], "$binary"]
        ]
    ]

Paths are relative to the root of the parsed structured representation.

### 7.2 Path Segments

Path segments may be:

- Strings representing object keys.
- Non-negative integers representing array indexes.

An empty path identifies the root value.

Path segments are represented independently to preserve keys containing periods or other special characters without ambiguity.

### 7.3 Full Reconstruction Index

The full reconstruction index identifies outermost extended type operators.

Nested values within an indexed operator are reconstructed as part of restoring that operator.

This prevents nested operators from being reconstructed more than once.

### 7.4 Binary Reconstruction Index

The binary reconstruction index identifies every binary reference, including references nested inside other extended type operators.

This allows binary content to be restored independently of other extended types.

### 7.5 Index Validation

Decoders must validate reconstruction entries before applying replacements.

Validation must ensure that:

- Paths use supported segment types.
- Paths reference existing own properties.
- Paths resolve to the expected operator.
- Binary-only entries reference binary operators.
- Reconstruction does not modify object prototypes.

Encoders must produce complete reconstruction indexes. For indexed binary-bearing frames, decoders compare the binary-only index against every binary operator discovered in the structured value. They validate the references using the frame version, reject omitted, duplicate, or extra binary entries, and reject unreferenced sections. This validation uses one structured traversal only for indexed frames that contain binary sections. `operators: false` validates references through its existing preservation traversal and does not use the reconstruction index.

Full reconstruction-index completeness for non-binary operators is not independently checked. Indexed non-binary decoding keeps the path-based fast route and validates each supplied target.

Implementations must not assume that indexed metadata received from an untrusted source is correct.

## 8. Encoding

With `operators: true`, encoding consists of the following operations:

1. Validate the input value.
2. Identify extended types.
3. Generate inline type representations.
4. Extract raw binary sections.
5. Optionally generate the reconstruction index.
6. Serialize the structured representation as JSON.
7. Construct the binary envelope.

Ordinary JSON-compatible values do not require extended type operators or a reconstruction index.

The encoded result is returned as a Uint8Array.

### 8.1 Encoding API

`encode(value, options)` defaults to operators:true. With operators:false, prepared owners contain `$binary: [bytes]` and references `{ $binary: index }`. Every section must be referenced. CRUD scope is identified by execute, falling back to method when execute is nullish and uses each object in object as an independent owner; other envelopes use root ownership. Re-encoding removes collections and translates local indexes to global section indexes without mutating input. Shared buffers are unsupported. Index generation can be disabled with index:false.

encodeSegments retains native Blob/File sections without reading them; encodeAsync materializes them for packed output. Synchronous encode rejects Blob/File.

## 9. Decoding

Decoding consists of the following operations:

1. Validate and read the envelope.
2. Extract the structured representation.
3. Identify the binary sections.
4. Parse the structured JSON.
5. Reconstruct extended values when requested.

With native reconstruction enabled, if the payload contains no extended type operators, the parsed structured representation is returned directly. When a reconstruction index is available, it is used automatically; otherwise, the decoder discovers extended types through structured traversal. With `operators: false`, binary references are instead discovered by traversal of the parsed representation and the reconstruction index is not used for that conversion.

### 9.1 Decoding API

Default operators:false preserves non-binary operators and returns owner-local references and raw Uint8Array collections:

    { src: { $binary: 0 }, $binary: [bytes] }

operators:true reconstructs non-binary native values and raw binary bytes; operators:"binary" reconstructs only binary bytes. The legacy reconstruct option remains accepted. Sections must belong to exactly one owner. Ordinary strings are not references. decodeSegmentsAsync accepts Blob sections and materializes their bytes. Legacy prepared descriptor collections are not supported.

## 10. Type Fidelity

CoSON preserves supported values according to their defined representations.

Supported values include:

- String.
- Number.
- Boolean.
- Null.
- Undefined.
- BigInt.
- NaN.
- Infinity.
- Negative Infinity.
- Negative zero.
- Object.
- Array.
- Date.
- RegExp.
- Map.
- Set.
- ArrayBuffer.
- DataView.
- Supported typed arrays.
- Buffer where available.

The format preserves supported non-binary native values and exact binary bytes, not original binary constructors or arbitrary runtime identity.

## 11. Unsupported Values

The current format does not preserve:

- Functions.
- Symbols as values.
- Enumerable symbol keys.
- Circular references.
- Repeated or shared object references.
- WeakMap.
- WeakSet.
- Promise.
- Arbitrary class instances.
- SharedArrayBuffer.
- Sparse arrays.
- Custom array properties.
- Accessor properties on structured objects.
- Custom serialization methods.
- Arbitrary object prototypes.

Objects with null prototypes are represented as ordinary objects.

Custom properties attached to supported native objects are not preserved.

Unsupported input values must be rejected when identified by the encoder.

## 12. Validation and Security

Decoders must reject malformed or unsupported payloads.

Validation includes:

- Invalid magic bytes.
- Unsupported format versions.
- Unsupported feature flags.
- Invalid variable integers.
- Invalid UTF-8.
- Invalid JSON.
- Truncated sections.
- Invalid binary references.
- Invalid binary lengths.
- Invalid alignment padding.
- Malformed type operators encountered during reconstruction.
- Invalid reconstruction paths.
- Unexpected trailing bytes.

Decoders must not execute code contained in serialized data.

Reserved operator names must not be interpreted outside their defined representations.

Implementations must protect against prototype modification and unsafe property assignment.

The format does not provide authentication, encryption, compression, or integrity verification.

Applications receiving untrusted payloads should establish appropriate resource limits and transport security.

## 13. Versioning

The wire format version identifies the envelope and representation rules required to decode a payload.

Wire format versions are independent of software package versions.

Decoders must reject unsupported wire format versions.

Existing type identifiers and operator meanings must not be reassigned within a compatible format revision.

New binary frames use version 5 and numeric references; versions 3 and 4 use validated legacy `[index, typeId]` references. Version 5 frames require binary sections. Readers accept versions 3–5 and reject reference forms that do not match the version. Segmented output includes a version property; legacy unversioned segments accept both reference forms. Older decoders cannot decode normalized binary markers. Transport compatibility must be coordinated separately.

## 14. Interoperability

CoSON is independent of any specific:

- Programming language.
- Network protocol.
- Database engine.
- Filesystem.
- Storage provider.
- Application framework.

A compatible implementation may use different internal encoding and decoding strategies, provided it produces and interprets the defined representations correctly.

Implementations may support different subsets of native types according to runtime capabilities.

Unsupported types must not be silently converted when lossless reconstruction is required.

## 15. Design Principles

CoSON is designed around the following principles:

- Preserve structure.
- Preserve non-binary types.
- Preserve binary content.
- Reuse native JSON processing.
- Avoid unnecessary transformations.
- Avoid unnecessary document traversal.
- Minimize copying and memory allocation.
- Prefer direct reconstruction when metadata is available.
- Maintain transport and storage independence.

The format separates structured representation from raw binary content while maintaining a unified serialization envelope.

Performance optimizations must not compromise the fidelity of supported values.
