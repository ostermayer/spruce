package com.spruceapp.audioalign

import android.system.Os
import java.io.File
import java.io.FileInputStream
import java.security.MessageDigest

/**
 * SHA-256 of every byte of a downloaded file, as lowercase hex: the file's identity for its DAI
 * alignment. Kept per file identity (path, size, change time, inode), so a download replaced at
 * the same address is hashed afresh. Stops between chunks once cancelled.
 */
object FileContentHash {
  private const val CHUNK = 1 shl 20
  private const val KEPT = 32

  private data class Identity(val path: String, val size: Long, val modified: Long, val inode: Long)

  private val kept = LinkedHashMap<Identity, String>()

  private fun identityOf(path: String): Identity {
    val file = File(path)
    return Identity(path, file.length(), file.lastModified(), Os.stat(path).st_ino)
  }

  fun of(path: String, cancelled: () -> Boolean): String {
    val identity = identityOf(path)
    synchronized(kept) { kept[identity]?.let { return it } }
    val digest = MessageDigest.getInstance("SHA-256")
    val buffer = ByteArray(CHUNK)
    FileInputStream(path).use { input ->
      while (true) {
        if (cancelled()) throw AudioWindowDecoder.Stopped("cancelled")
        val read = input.read(buffer)
        if (read < 0) break
        digest.update(buffer, 0, read)
      }
    }
    val hex = digest.digest().joinToString("") { "%02x".format(it) }
    synchronized(kept) {
      if (kept.size >= KEPT) kept.remove(kept.keys.first())
      kept[identity] = hex
    }
    return hex
  }
}
