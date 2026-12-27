package com.shifamily.pocketagent.core

/**
 * Pure Kotlin/JVM ISO/IEC 18004 QR Code encoder (Byte mode, Error Correction Level M,
 * Versions 1..20, up to 666 UTF-8 bytes) with zero third-party dependencies (PA-410).
 *
 * Powers [RouteHandoffQRDialog] cross-device Android <-> iPhone/iPad/Mac QR handoff
 * without adding external barcode-generation binaries.
 */
data class QRCodeMatrix(
    val version: Int,
    val size: Int,
    private val modules: BooleanArray,
) {
    fun isDark(x: Int, y: Int): Boolean {
        if (x !in 0 until size || y !in 0 until size) return false
        return modules[y * size + x]
    }

    override fun equals(other: Any?): Boolean {
        if (this === other) return true
        if (other !is QRCodeMatrix) return false
        return version == other.version && size == other.size && modules.contentEquals(other.modules)
    }

    override fun hashCode(): Int {
        var r = version
        r = 31 * r + size
        r = 31 * r + modules.contentHashCode()
        return r
    }

    companion object {
        // Error Correction Level M specification per ISO/IEC 18004 Table 9 (Versions 1..20).
        // Each entry: (totalCodewords, ecCodewordsPerBlock, group1Blocks, group1DataCw, group2Blocks, group2DataCw)
        private data class EcSpecM(
            val totalCodewords: Int,
            val ecPerBlock: Int,
            val g1Blocks: Int,
            val g1DataCw: Int,
            val g2Blocks: Int = 0,
            val g2DataCw: Int = 0,
        ) {
            val totalDataCodewords: Int get() = g1Blocks * g1DataCw + g2Blocks * g2DataCw
        }

        private val EC_SPECS_M: Array<EcSpecM> = arrayOf(
            EcSpecM(0, 0, 0, 0), // unused index 0
            EcSpecM(26, 10, 1, 16), // v1
            EcSpecM(44, 16, 1, 28), // v2
            EcSpecM(70, 26, 1, 44), // v3
            EcSpecM(100, 18, 2, 32), // v4
            EcSpecM(134, 24, 2, 43), // v5
            EcSpecM(172, 16, 4, 27), // v6
            EcSpecM(196, 18, 4, 31), // v7
            EcSpecM(242, 22, 2, 38, 2, 39), // v8
            EcSpecM(292, 22, 3, 36, 2, 37), // v9
            EcSpecM(346, 26, 4, 43, 1, 44), // v10
            EcSpecM(404, 30, 1, 50, 4, 51), // v11
            EcSpecM(466, 22, 6, 36, 2, 37), // v12
            EcSpecM(532, 22, 8, 37, 1, 38), // v13
            EcSpecM(581, 24, 4, 40, 5, 41), // v14
            EcSpecM(655, 24, 5, 41, 5, 42), // v15
            EcSpecM(733, 28, 7, 45, 3, 46), // v16
            EcSpecM(815, 28, 10, 46, 1, 47), // v17
            EcSpecM(901, 26, 9, 43, 4, 44), // v18
            EcSpecM(991, 26, 3, 44, 11, 45), // v19
            EcSpecM(1085, 26, 3, 41, 13, 42), // v20
        )

        private val ALIGNMENT_PATTERNS: Array<IntArray> = arrayOf(
            intArrayOf(), // 0
            intArrayOf(), // 1
            intArrayOf(6, 18), // 2
            intArrayOf(6, 22), // 3
            intArrayOf(6, 26), // 4
            intArrayOf(6, 30), // 5
            intArrayOf(6, 34), // 6
            intArrayOf(6, 22, 38), // 7
            intArrayOf(6, 24, 42), // 8
            intArrayOf(6, 26, 46), // 9
            intArrayOf(6, 28, 50), // 10
            intArrayOf(6, 30, 54), // 11
            intArrayOf(6, 32, 58), // 12
            intArrayOf(6, 34, 62), // 13
            intArrayOf(6, 26, 46, 66), // 14
            intArrayOf(6, 26, 48, 70), // 15
            intArrayOf(6, 26, 50, 74), // 16
            intArrayOf(6, 30, 54, 78), // 17
            intArrayOf(6, 30, 56, 82), // 18
            intArrayOf(6, 30, 58, 86), // 19
            intArrayOf(6, 34, 62, 90), // 20
        )

        /** Encodes [text] as UTF-8 bytes into an ISO/IEC 18004 QR Code (EC Level M). */
        fun encode(text: String): QRCodeMatrix? {
            if (text.isEmpty()) return null
            val bytes = text.toByteArray(Charsets.UTF_8)
            val version = chooseVersion(bytes.size) ?: return null
            val spec = EC_SPECS_M[version]

            val dataCodewords = buildDataCodewords(bytes, version, spec.totalDataCodewords)
            val finalCodewords = interleaveWithReedSolomon(dataCodewords, spec)

            val size = version * 4 + 17
            val isFunction = BooleanArray(size * size)
            val baseModules = BooleanArray(size * size)

            drawFunctionPatterns(version, size, baseModules, isFunction)
            drawCodewords(finalCodewords, size, baseModules, isFunction)

            var bestMask = 0
            var bestPenalty = Int.MAX_VALUE
            var bestModules: BooleanArray? = null

            for (mask in 0 until 8) {
                val candidate = baseModules.copyOf()
                applyMask(mask, size, candidate, isFunction)
                drawFormatBits(mask, size, candidate)
                val penalty = evaluatePenalty(size, candidate)
                if (penalty < bestPenalty) {
                    bestPenalty = penalty
                    bestMask = mask
                    bestModules = candidate
                }
            }

            return QRCodeMatrix(
                version = version,
                size = size,
                modules = bestModules ?: baseModules.also { drawFormatBits(bestMask, size, it) },
            )
        }

        private fun chooseVersion(byteLen: Int): Int? {
            for (v in 1..20) {
                val countBits = if (v < 10) 8 else 16
                val totalDataBits = EC_SPECS_M[v].totalDataCodewords * 8
                val requiredBits = 4 + countBits + byteLen * 8
                if (requiredBits <= totalDataBits) return v
            }
            return null
        }

        private fun buildDataCodewords(
            bytes: ByteArray,
            version: Int,
            dataCapacityBytes: Int,
        ): ByteArray {
            val bits = ArrayList<Boolean>(dataCapacityBytes * 8)

            fun appendBits(value: Int, count: Int) {
                for (i in (count - 1) downTo 0) {
                    bits.add(((value ushr i) and 1) != 0)
                }
            }

            // Byte mode indicator = 0100
            appendBits(0b0100, 4)
            val countBits = if (version < 10) 8 else 16
            appendBits(bytes.size, countBits)
            for (b in bytes) {
                appendBits(b.toInt() and 0xFF, 8)
            }

            val capacityBits = dataCapacityBytes * 8
            val terminatorBits = minOf(4, capacityBits - bits.size)
            appendBits(0, terminatorBits)
            while (bits.size % 8 != 0) {
                bits.add(false)
            }

            val out = ByteArray(dataCapacityBytes)
            var byteIdx = 0
            var bitPos = 0
            while (bitPos < bits.size) {
                var v = 0
                for (k in 0 until 8) {
                    v = (v shl 1) or (if (bits[bitPos + k]) 1 else 0)
                }
                out[byteIdx++] = v.toByte()
                bitPos += 8
            }

            var padToggle = false
            while (byteIdx < dataCapacityBytes) {
                out[byteIdx++] = (if (padToggle) 0x11 else 0xEC).toByte()
                padToggle = !padToggle
            }
            return out
        }

        private fun interleaveWithReedSolomon(data: ByteArray, spec: EcSpecM): ByteArray {
            val gen = reedSolomonGenerator(spec.ecPerBlock)
            val dataBlocks = ArrayList<ByteArray>(spec.g1Blocks + spec.g2Blocks)
            val ecBlocks = ArrayList<ByteArray>(spec.g1Blocks + spec.g2Blocks)

            var offset = 0
            repeat(spec.g1Blocks) {
                val block = data.copyOfRange(offset, offset + spec.g1DataCw)
                offset += spec.g1DataCw
                dataBlocks.add(block)
                ecBlocks.add(reedSolomonRemainder(block, gen))
            }
            repeat(spec.g2Blocks) {
                val block = data.copyOfRange(offset, offset + spec.g2DataCw)
                offset += spec.g2DataCw
                dataBlocks.add(block)
                ecBlocks.add(reedSolomonRemainder(block, gen))
            }

            val maxDataLen = maxOf(spec.g1DataCw, spec.g2DataCw)
            val result = ByteArray(spec.totalCodewords)
            var pos = 0
            for (i in 0 until maxDataLen) {
                for (block in dataBlocks) {
                    if (i < block.size) result[pos++] = block[i]
                }
            }
            for (i in 0 until spec.ecPerBlock) {
                for (ec in ecBlocks) {
                    result[pos++] = ec[i]
                }
            }
            return result
        }

        private fun gfMultiply(a: Int, b: Int): Int {
            var x = a and 0xFF
            var y = b and 0xFF
            var z = 0
            for (i in 7 downTo 0) {
                z = (z shl 1) xor ((z ushr 7) * 0x11D)
                z = z xor (((y ushr i) and 1) * x)
            }
            return z and 0xFF
        }

        private fun reedSolomonGenerator(degree: Int): IntArray {
            val result = IntArray(degree)
            result[degree - 1] = 1
            var root = 1
            for (i in 0 until degree) {
                for (j in 0 until degree) {
                    result[j] = gfMultiply(result[j], root)
                    if (j + 1 < degree) {
                        result[j] = result[j] xor result[j + 1]
                    }
                }
                root = gfMultiply(root, 0x02)
            }
            return result
        }

        private fun reedSolomonRemainder(data: ByteArray, generator: IntArray): ByteArray {
            val degree = generator.size
            val rem = IntArray(degree)
            for (b in data) {
                val factor = (b.toInt() and 0xFF) xor rem[0]
                System.arraycopy(rem, 1, rem, 0, degree - 1)
                rem[degree - 1] = 0
                for (j in 0 until degree) {
                    rem[j] = rem[j] xor gfMultiply(generator[j], factor)
                }
            }
            return ByteArray(degree) { rem[it].toByte() }
        }

        private fun drawFunctionPatterns(
            version: Int,
            size: Int,
            modules: BooleanArray,
            isFunction: BooleanArray,
        ) {
            fun setFn(x: Int, y: Int, dark: Boolean) {
                val idx = y * size + x
                modules[idx] = dark
                isFunction[idx] = true
            }

            // Timing patterns
            for (i in 0 until size) {
                setFn(6, i, i % 2 == 0)
                setFn(i, 6, i % 2 == 0)
            }

            // Three finder patterns + separators
            drawFinderPattern(3, 3, size, ::setFn)
            drawFinderPattern(size - 4, 3, size, ::setFn)
            drawFinderPattern(3, size - 4, size, ::setFn)

            // Alignment patterns
            val alignPos = ALIGNMENT_PATTERNS[version]
            for (i in alignPos.indices) {
                for (j in alignPos.indices) {
                    val isFinderCorner = (i == 0 && j == 0) ||
                        (i == 0 && j == alignPos.lastIndex) ||
                        (i == alignPos.lastIndex && j == 0)
                    if (isFinderCorner) continue
                    val cx = alignPos[i]
                    val cy = alignPos[j]
                    for (dy in -2..2) {
                        for (dx in -2..2) {
                            val dist = maxOf(kotlin.math.abs(dx), kotlin.math.abs(dy))
                            setFn(cx + dx, cy + dy, dist != 1)
                        }
                    }
                }
            }

            // Reserve format info bits (drawn after mask selection)
            for (i in 0..8) {
                if (i != 6) {
                    setFn(8, i, false)
                    setFn(i, 8, false)
                }
            }
            for (i in (size - 8) until size) {
                setFn(8, i, false)
                setFn(i, 8, false)
            }
            setFn(8, size - 8, true) // Dark module

            // Version info bits (Version >= 7)
            if (version >= 7) {
                var rem = version
                repeat(12) {
                    rem = (rem shl 1) xor ((rem ushr 11) * 0x1F25)
                }
                val bits = (version shl 12) or rem
                for (i in 0 until 18) {
                    val dark = ((bits ushr i) and 1) != 0
                    val a = size - 11 + (i % 3)
                    val b = i / 3
                    setFn(a, b, dark)
                    setFn(b, a, dark)
                }
            }
        }

        private fun drawFinderPattern(
            cx: Int,
            cy: Int,
            size: Int,
            setFn: (Int, Int, Boolean) -> Unit,
        ) {
            for (dy in -4..4) {
                for (dx in -4..4) {
                    val x = cx + dx
                    val y = cy + dy
                    if (x in 0 until size && y in 0 until size) {
                        val dist = maxOf(kotlin.math.abs(dx), kotlin.math.abs(dy))
                        setFn(x, y, dist != 2 && dist != 4)
                    }
                }
            }
        }

        private fun drawFormatBits(mask: Int, size: Int, modules: BooleanArray) {
            // EC level M = 00 in format info (ISO/IEC 18004 Table 12: L=01, M=00, Q=11, H=10)
            val data = (0b00 shl 3) or mask
            var rem = data
            repeat(10) {
                rem = (rem shl 1) xor ((rem ushr 9) * 0x537)
            }
            val bits = ((data shl 10) or rem) xor 0x5412

            fun bit(i: Int): Boolean = ((bits ushr i) and 1) != 0

            // First copy around top-left finder
            for (i in 0..5) modules[i * size + 8] = bit(i)
            modules[7 * size + 8] = bit(6)
            modules[8 * size + 8] = bit(7)
            modules[8 * size + 7] = bit(8)
            for (i in 9..14) modules[8 * size + (14 - i)] = bit(i)

            // Second copy split across bottom-left & top-right
            for (i in 0..7) modules[8 * size + (size - 1 - i)] = bit(i)
            for (i in 8..14) modules[(size - 15 + i) * size + 8] = bit(i)
            modules[(size - 8) * size + 8] = true
        }

        private fun drawCodewords(
            codewords: ByteArray,
            size: Int,
            modules: BooleanArray,
            isFunction: BooleanArray,
        ) {
            var bitIndex = 0
            val totalBits = codewords.size * 8
            var right = size - 1
            while (right >= 1) {
                if (right == 6) right = 5
                val upward = ((right + 1) and 2) == 0
                for (vert in 0 until size) {
                    val y = if (upward) size - 1 - vert else vert
                    for (j in 0 until 2) {
                        val x = right - j
                        val idx = y * size + x
                        if (!isFunction[idx]) {
                            val dark = if (bitIndex < totalBits) {
                                ((codewords[bitIndex ushr 3].toInt() ushr (7 - (bitIndex and 7))) and 1) != 0
                            } else {
                                false
                            }
                            modules[idx] = dark
                            bitIndex += 1
                        }
                    }
                }
                right -= 2
            }
        }

        private fun applyMask(
            mask: Int,
            size: Int,
            modules: BooleanArray,
            isFunction: BooleanArray,
        ) {
            for (y in 0 until size) {
                for (x in 0 until size) {
                    val idx = y * size + x
                    if (isFunction[idx]) continue
                    val invert = when (mask) {
                        0 -> (x + y) % 2 == 0
                        1 -> y % 2 == 0
                        2 -> x % 3 == 0
                        3 -> (x + y) % 3 == 0
                        4 -> (x / 3 + y / 2) % 2 == 0
                        5 -> (x * y) % 2 + (x * y) % 3 == 0
                        6 -> ((x * y) % 2 + (x * y) % 3) % 2 == 0
                        7 -> ((x + y) % 2 + (x * y) % 3) % 2 == 0
                        else -> false
                    }
                    if (invert) {
                        modules[idx] = !modules[idx]
                    }
                }
            }
        }

        private fun evaluatePenalty(size: Int, modules: BooleanArray): Int {
            var score = 0

            // Rule 1: adjacent modules in row/column
            for (y in 0 until size) {
                var runColor = modules[y * size]
                var runLen = 1
                for (x in 1 until size) {
                    val c = modules[y * size + x]
                    if (c == runColor) {
                        runLen += 1
                        if (runLen == 5) score += 3 else if (runLen > 5) score += 1
                    } else {
                        runColor = c
                        runLen = 1
                    }
                }
            }
            for (x in 0 until size) {
                var runColor = modules[x]
                var runLen = 1
                for (y in 1 until size) {
                    val c = modules[y * size + x]
                    if (c == runColor) {
                        runLen += 1
                        if (runLen == 5) score += 3 else if (runLen > 5) score += 1
                    } else {
                        runColor = c
                        runLen = 1
                    }
                }
            }

            // Rule 2: 2x2 blocks of same color
            for (y in 0 until size - 1) {
                for (x in 0 until size - 1) {
                    val c = modules[y * size + x]
                    if (c == modules[y * size + x + 1] &&
                        c == modules[(y + 1) * size + x] &&
                        c == modules[(y + 1) * size + x + 1]
                    ) {
                        score += 3
                    }
                }
            }

            // Rule 4: dark ratio balance
            var darkCount = 0
            for (m in modules) if (m) darkCount += 1
            val total = size * size
            val k = kotlin.math.abs(darkCount * 20 - total * 10) / total
            score += k * 10

            return score
        }
    }
}
