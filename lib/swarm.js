// A peer-wire-swarm (TCP only) that is able to encrypt its connections.
//
// peer-wire-swarm has no hook between its sockets and its wires, so the methods
// that connect them are overridden here. Everything else is inherited.

var net = require('net')
var util = require('util')
var PeerWireSwarm = require('peer-wire-swarm')
var peerWireProtocol = require('peer-wire-protocol')
var mse = require('./mse')

var RECONNECT_WAIT = [1000, 5000, 15000]
var ENCRYPTION_TIMEOUT = 8000 // before falling back to plaintext

// Creates the wire of a connection. negotiate(cb) runs the encryption handshake
var createWire = function (swarm, connection, negotiate, onhandshake) {
  var wire = peerWireProtocol(swarm._pwp)
  var session = null
  var closed = false

  var destroy = function () {
    connection.destroy()
  }

  var handshakeTimeout = setTimeout(destroy, swarm.handshakeTimeout)
  if (handshakeTimeout.unref) handshakeTimeout.unref()

  wire.encrypted = false

  wire.once('handshake', function (infoHash) {
    clearTimeout(handshakeTimeout)
    onhandshake(infoHash, session)
  })

  // The wire can only close the connection by itself once they are piped
  wire.on('close', function () {
    if (!session) destroy()
  })

  connection.on('end', destroy)
  connection.on('error', destroy)
  connection.on('close', function () {
    closed = true
    clearTimeout(handshakeTimeout)
    wire.destroy()
    // Makes sure that the wire always emits end, even when nothing reads it
    wire.unpipe()
    wire.resume()
  })

  // Lets the caller queue the first bytes on the wire
  process.nextTick(function () {
    if (closed || connection.destroyed) return
    negotiate(wire, function (err, result) {
      if (err || closed || connection.destroyed) return destroy()

      session = result
      wire.encrypted = session.encrypted

      var input = wire
      if (session.encrypted) {
        input = session.decrypt
        connection.pipe(session.decrypt).pipe(wire).pipe(session.encrypt).pipe(connection)
      } else {
        connection.pipe(wire).pipe(connection)
      }

      if (session.payload.length) wire.write(session.payload)
      if (session.rest.length) input.write(session.rest)
    })
  })

  return wire
}

var plaintext = function (wire, cb) {
  cb(null, {encrypted: false, payload: [], rest: []})
}

// Swarms listening on the same port share a server
var pools = {}

var leave = function (port, swarm) {
  var pool = pools[port]
  var infoHash = swarm.infoHash.toString('hex')
  if (!pool || pool.swarms[infoHash] !== swarm) return

  delete pool.swarms[infoHash]
  if (Object.keys(pool.swarms).length) return
  pool.server.close()
  delete pools[port]
}

var createPool = function (port) {
  var pool = {swarms: {}, server: null, listening: false}

  var candidates = function () {
    return Object.keys(pool.swarms).map(function (infoHash) {
      return pool.swarms[infoHash]
    }).filter(function (swarm) {
      return swarm.encryption !== 'disabled'
    }).map(function (swarm) {
      return {infoHash: swarm.infoHash, allowPlaintext: swarm.encryption !== 'required'}
    })
  }

  pool.server = net.createServer(function (connection) {
    var any = pool.swarms[Object.keys(pool.swarms)[0]]
    if (!any) return connection.destroy()

    var negotiate = function (wire, cb) {
      mse.accept(connection, {candidates: candidates}, cb)
    }

    var wire = createWire(any, connection, negotiate, function (infoHash, session) {
      var swarm = pool.swarms[infoHash.toString('hex')]
      if (!swarm) return connection.destroy()
      if (session.infoHash && !session.infoHash.equals(infoHash)) return connection.destroy()
      if (swarm.encryption === 'required' && !session.encrypted) return connection.destroy()
      swarm._onincoming(connection, wire)
    })
  })

  pool.server.listen(port, function () {
    pool.listening = true
    Object.keys(pool.swarms).forEach(function (infoHash) {
      pool.swarms[infoHash].emit('listening')
    })
  })

  return pool
}

var join = function (port, swarm) {
  var pool = pools[port] = pools[port] || createPool(port)
  var infoHash = swarm.infoHash.toString('hex')

  if (pool.listening) {
    process.nextTick(function () {
      swarm.emit('listening')
    })
  }
  if (pool.swarms[infoHash]) {
    process.nextTick(function () {
      swarm.emit('error', new Error('port and info hash already in use'))
    })
    return
  }

  pool.swarms[infoHash] = swarm
}

var Swarm = function (infoHash, peerId, opts) {
  if (!(this instanceof Swarm)) return new Swarm(infoHash, peerId, opts)
  PeerWireSwarm.call(this, infoHash, peerId, opts)
  this.encryption = (opts && opts.encryption) || 'disabled'
  this.encryptionTimeout = (opts && opts.encryptionTimeout) || ENCRYPTION_TIMEOUT
}

util.inherits(Swarm, PeerWireSwarm)

Swarm.prototype.listen = function (port, onlistening) {
  if (onlistening) this.once('listening', onlistening)
  this.port = port
  join(port, this)
}

Swarm.prototype.destroy = function () {
  PeerWireSwarm.prototype.destroy.call(this)
  leave(this.port, this)
}

Swarm.prototype._drain = function () {
  if (this.connections.length >= this.size || this.paused) return

  var self = this
  var addr = this._shift()
  if (!addr) return

  var peer = this._peers[addr]
  if (!peer) return

  if (peer.timeout) clearTimeout(peer.timeout)
  peer.node = null
  peer.timeout = null

  var repush = function () {
    peer.node = self._queues[peer.priority].push(addr)
    self._drain()
  }

  var parts = addr.split(':')
  var connection = net.connect(parts[1], parts[0])
  var encrypt = this.encryption !== 'disabled' && !peer.plaintext
  var fallback = false // retry without encryption when this connection closes
  var encryptionTimeout = null

  var connectTimeout = setTimeout(function () {
    connection.destroy()
  }, this.connectTimeout)
  if (connectTimeout.unref) connectTimeout.unref()

  connection.on('connect', function () {
    clearTimeout(connectTimeout)
    if (!encrypt || self.encryption === 'required') return
    fallback = true
    encryptionTimeout = setTimeout(function () {
      connection.destroy()
    }, self.encryptionTimeout)
    if (encryptionTimeout.unref) encryptionTimeout.unref()
  })

  connection.on('close', function () {
    clearTimeout(connectTimeout)
    clearTimeout(encryptionTimeout)
  })

  var negotiate = !encrypt ? plaintext : function (wire, cb) {
    mse.connect(connection, {
      infoHash: self.infoHash,
      allowPlaintext: self.encryption !== 'required',
      payload: wire.read() // our bittorrent handshake
    }, function (err, session) {
      if (!err) {
        fallback = false
        clearTimeout(encryptionTimeout)
      }
      cb(err, session)
    })
  }

  var wire = createWire(this, connection, negotiate, function (infoHash) {
    if (!infoHash.equals(self.infoHash)) return connection.destroy()
    peer.reconnect = true
    peer.retries = 0
    self._onwire(connection, wire)
  })

  wire.on('end', function () {
    peer.wire = null
    if (self._destroyed || self._peers[addr] !== peer) return // removed
    if (fallback) {
      peer.plaintext = true
      return repush()
    }
    if (!peer.reconnect || peer.retries >= RECONNECT_WAIT.length) return self._remove(addr)
    peer.timeout = setTimeout(repush, RECONNECT_WAIT[peer.retries++])
  })

  peer.wire = wire
  this._onconnection(connection)

  wire.peerAddress = addr
  wire.handshake(this.infoHash, this.peerId, this.handshake)
}

module.exports = Swarm
