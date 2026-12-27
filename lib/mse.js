// Message Stream Encryption / Protocol Encryption (MSE/PE)
// Spec: https://wiki.vuze.com/w/Message_Stream_Encryption

var crypto = require('crypto')
var util = require('util')
var Transform = require('stream').Transform
var bufferFrom = require('buffer-from')

var PRIME = 'ffffffffffffffffc90fdaa22168c234c4c6628b80dc1cd129024e088a67cc74' +
  '020bbea63b139b22514a08798e3404ddef9519b3cd3a431b302b0a6df25f1437' +
  '4fe1356d6d51c245e485b576625e7ec6f44c42e9a63a36210000000000090563'
var KEY_LENGTH = 96
var MAX_PADDING = 512
var RC4_DISCARD = 1024

var VC = bufferFrom([0, 0, 0, 0, 0, 0, 0, 0])
var PROTOCOL_HEADER = bufferFrom('\x13BitTorrent protocol', 'ascii')

var CRYPTO_PLAINTEXT = 1
var CRYPTO_RC4 = 2

var EMPTY = bufferFrom([])

var hash = function () {
  var sha = crypto.createHash('sha1')
  for (var i = 0; i < arguments.length; i++) sha.update(arguments[i])
  return sha.digest()
}

var xor = function (a, b) {
  var out = bufferFrom(a)
  for (var i = 0; i < out.length; i++) out[i] ^= b[i]
  return out
}

var uint = function (value, bytes) {
  var out = []
  while (bytes--) out.push((value >>> (8 * bytes)) & 0xff)
  return bufferFrom(out)
}

// DH values are always sent and hashed as 96 bytes, big endian
var leftPad = function (buf) {
  if (buf.length >= KEY_LENGTH) return buf
  var zeros = []
  while (zeros.length < KEY_LENGTH - buf.length) zeros.push(0)
  return Buffer.concat([bufferFrom(zeros), buf])
}

var randomPadding = function () {
  return crypto.randomBytes(crypto.randomBytes(2).readUInt16BE(0) % (MAX_PADDING + 1))
}

// Implemented here since OpenSSL 3 (node 17+) does not provide RC4 anymore
var RC4 = function (key) {
  var s = this._s = []
  var i, j, tmp

  for (i = 0; i < 256; i++) s[i] = i
  for (i = 0, j = 0; i < 256; i++) {
    j = (j + s[i] + key[i % key.length]) & 0xff
    tmp = s[i]
    s[i] = s[j]
    s[j] = tmp
  }

  this._i = 0
  this._j = 0
}

// Never modifies its input, as the wire may share the buffers it sends
RC4.prototype.update = function (buf) {
  var out = bufferFrom(buf)
  var s = this._s
  var i = this._i
  var j = this._j

  for (var n = 0; n < out.length; n++) {
    i = (i + 1) & 0xff
    var a = s[i]
    j = (j + a) & 0xff
    var b = s[j]
    s[i] = b
    s[j] = a
    out[n] ^= s[(a + b) & 0xff]
  }

  this._i = i
  this._j = j
  return out
}

var createCipher = function (name, secret, infoHash) {
  var rc4 = new RC4(hash(name, secret, infoHash))
  for (var i = 0; i < RC4_DISCARD / VC.length; i++) rc4.update(VC)
  return rc4
}

var CipherStream = function (rc4) {
  Transform.call(this)
  this._rc4 = rc4
}

util.inherits(CipherStream, Transform)

CipherStream.prototype._transform = function (data, enc, cb) {
  cb(null, this._rc4.update(data))
}

// Pulls exact amounts of bytes out of a socket, until release() is called
var Reader = function (socket, onerror) {
  var self = this

  this._socket = socket
  this._buffer = EMPTY
  this._parser = null
  this._onerror = onerror
  this._ondata = function (data) {
    self._buffer = self._buffer.length ? Buffer.concat([self._buffer, data]) : data
    self._drain()
  }

  socket.on('data', this._ondata)
}

Reader.prototype._drain = function () {
  while (this._parser) {
    var parser = this._parser
    this._parser = null
    if (!parser()) {
      this._parser = parser
      return
    }
  }
}

Reader.prototype._next = function (parser) {
  this._parser = parser
}

Reader.prototype._consume = function (length) {
  var data = this._buffer.slice(0, length)
  this._buffer = this._buffer.slice(length)
  return data
}

Reader.prototype.read = function (length, cb) {
  var self = this
  this._next(function () {
    if (self._buffer.length < length) return false
    cb(self._consume(length))
    return true
  })
}

// Skips the random padding, up to and including the pattern
Reader.prototype.sync = function (pattern, cb) {
  var self = this
  this._next(function () {
    var limit = MAX_PADDING + pattern.length
    var window = self._buffer.slice(0, limit)
    var index = window.indexOf(pattern)
    if (index === -1) {
      if (window.length < limit) return false
      self.fail('unable to synchronize')
      return true
    }
    self._consume(index + pattern.length)
    cb()
    return true
  })
}

// Resolves whether the stream starts with the given bytes, without consuming them
Reader.prototype.startsWith = function (prefix, cb) {
  var self = this
  this._next(function () {
    var length = Math.min(self._buffer.length, prefix.length)
    var equal = self._buffer.slice(0, length).equals(prefix.slice(0, length))
    if (equal && length < prefix.length) return false
    cb(equal)
    return true
  })
}

Reader.prototype.fail = function (message) {
  this.release()
  this._onerror(new Error('encryption handshake failed: ' + message))
}

// Stops reading and returns the bytes that were received but not consumed
Reader.prototype.release = function () {
  this._socket.removeListener('data', this._ondata)
  this._parser = null
  return this._consume(this._buffer.length)
}

var createKeys = function () {
  var dh = crypto.createDiffieHellman(PRIME, 'hex', 2)
  dh.generateKeys()
  return dh
}

var computeSecret = function (dh, publicKey) {
  try {
    return leftPad(dh.computeSecret(publicKey))
  } catch (err) {
    return null // invalid public key
  }
}

var createSession = function (method, infoHash, encrypt, decrypt, payload, rest) {
  var encrypted = method === CRYPTO_RC4
  return {
    infoHash: infoHash,
    encrypted: encrypted,
    encrypt: encrypted ? new CipherStream(encrypt) : null,
    decrypt: encrypted ? new CipherStream(decrypt) : null,
    payload: payload, // already decrypted
    rest: rest // received after the handshake, still has to go through decrypt
  }
}

// Outgoing handshake. Options are
//   infoHash: the torrent to connect to
//   allowPlaintext: let the peer pick plaintext after the handshake
//   payload: first bytes to send to the peer
exports.connect = function (socket, opts, cb) {
  var dh = createKeys()
  var infoHash = opts.infoHash
  var payload = opts.payload || EMPTY
  var provide = opts.allowPlaintext ? CRYPTO_RC4 | CRYPTO_PLAINTEXT : CRYPTO_RC4
  var reader = new Reader(socket, cb)

  socket.write(Buffer.concat([leftPad(dh.getPublicKey()), randomPadding()]))

  reader.read(KEY_LENGTH, function (publicKey) {
    var secret = computeSecret(dh, publicKey)
    if (!secret) return reader.fail('invalid public key')

    var encrypt = createCipher('keyA', secret, infoHash)
    var decrypt = createCipher('keyB', secret, infoHash)

    socket.write(Buffer.concat([
      hash('req1', secret),
      xor(hash('req2', infoHash), hash('req3', secret)),
      encrypt.update(Buffer.concat([VC, uint(provide, 4), uint(0, 2), uint(payload.length, 2), payload]))
    ]))

    // VC is all zeros so this both computes the encrypted VC and moves past it
    reader.sync(decrypt.update(VC), function () {
      reader.read(6, function (header) {
        header = decrypt.update(header)
        var method = header.readUInt32BE(0)
        var padding = header.readUInt16BE(4)

        if (method !== CRYPTO_RC4 && !(opts.allowPlaintext && method === CRYPTO_PLAINTEXT)) {
          return reader.fail('invalid crypto method')
        }
        if (padding > MAX_PADDING) return reader.fail('invalid padding')

        reader.read(padding, function (data) {
          decrypt.update(data)
          cb(null, createSession(method, infoHash, encrypt, decrypt, EMPTY, reader.release()))
        })
      })
    })
  })
}

// Incoming handshake. Options are
//   candidates: function returning the torrents that accept encrypted
//     connections, as a list of {infoHash: buffer, allowPlaintext: boolean}
// Peers that do not use MSE are detected, and get a session without infoHash
exports.accept = function (socket, opts, cb) {
  var reader = new Reader(socket, cb)

  reader.startsWith(PROTOCOL_HEADER, function (plain) {
    if (plain) return cb(null, createSession(CRYPTO_PLAINTEXT, null, null, null, EMPTY, reader.release()))
    if (!opts.candidates().length) return reader.fail('encryption is disabled')

    reader.read(KEY_LENGTH, function (publicKey) {
      var dh = createKeys()
      var secret = computeSecret(dh, publicKey)
      if (!secret) return reader.fail('invalid public key')

      socket.write(Buffer.concat([leftPad(dh.getPublicKey()), randomPadding()]))

      reader.sync(hash('req1', secret), function () {
        reader.read(20, function (id) {
          id = xor(id, hash('req3', secret))

          var torrent = opts.candidates().filter(function (candidate) {
            return hash('req2', candidate.infoHash).equals(id)
          })[0]
          if (!torrent) return reader.fail('unknown info hash')

          onsecret(secret, torrent)
        })
      })
    })
  })

  var onsecret = function (secret, torrent) {
    var encrypt = createCipher('keyB', secret, torrent.infoHash)
    var decrypt = createCipher('keyA', secret, torrent.infoHash)

    reader.read(14, function (header) {
      header = decrypt.update(header)
      var provide = header.readUInt32BE(8)
      var padding = header.readUInt16BE(12)
      var method = 0

      if (provide & CRYPTO_RC4) method = CRYPTO_RC4
      else if (torrent.allowPlaintext && (provide & CRYPTO_PLAINTEXT)) method = CRYPTO_PLAINTEXT

      if (!header.slice(0, 8).equals(VC)) return reader.fail('invalid verification constant')
      if (!method) return reader.fail('no supported crypto method')
      if (padding > MAX_PADDING) return reader.fail('invalid padding')

      reader.read(padding + 2, function (data) {
        reader.read(decrypt.update(data).readUInt16BE(padding), function (payload) {
          payload = decrypt.update(payload)
          socket.write(encrypt.update(Buffer.concat([VC, uint(method, 4), uint(0, 2)])))
          cb(null, createSession(method, torrent.infoHash, encrypt, decrypt, payload, reader.release()))
        })
      })
    })
  }
}
