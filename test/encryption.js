var test = require('tap').test
var torrents = require('../')
var mse = require('../lib/mse')
var fs = require('fs')
var net = require('net')
var path = require('path')
var bufferFrom = require('buffer-from')

var data = path.join(__dirname, 'data')
var torrent = fs.readFileSync(path.join(data, 'test.torrent'))
var expected = fs.readFileSync(path.join(data, 'Lorem ipsum.txt'))
var infoHash = bufferFrom('1cb9681dccbe6ef86ac797ab93840a4f0c4ccae8', 'hex')
var HEADER = 'BitTorrent protocol'

var SEED_PORT = 10010
var PROXY_PORT = 10011
var uid = 0

var create = function (encryption, opts) {
  opts = opts || {}
  opts.dht = false
  opts.tracker = false
  opts.encryption = encryption
  opts.name = 'torrent-stream-encryption-' + process.pid + '-' + (uid++)
  return torrents(torrent, opts)
}

var createSeed = function (encryption, cb) {
  var seed = create(encryption, {path: data})
  seed.on('ready', function () {
    seed.listen(SEED_PORT, function () {
      cb(seed)
    })
  })
}

// Forwards to the seed, recording what the peer sends on each connection
var createProxy = function (chunkSize, cb) {
  var sent = []
  var split = function (from, to) {
    from.on('data', function (buf) {
      for (var i = 0; i < buf.length; i += chunkSize) to.write(buf.slice(i, i + chunkSize))
    })
    from.on('error', function () {})
    from.on('close', function () {
      to.destroy()
    })
  }
  var server = net.createServer(function (socket) {
    var target = net.connect(SEED_PORT, '127.0.0.1')
    var index = sent.push('') - 1
    socket.setNoDelay(true)
    target.setNoDelay(true)
    socket.on('data', function (buf) {
      sent[index] += buf.toString('binary')
    })
    split(socket, target)
    split(target, socket)
  })
  server.listen(PROXY_PORT, function () {
    cb(server, sent)
  })
}

var download = function (engine, cb) {
  engine.on('ready', function () {
    var chunks = []
    engine.files[0].createReadStream()
      .on('data', function (chunk) { chunks.push(chunk) })
      .on('end', function () { cb(Buffer.concat(chunks)) })
  })
}

var cleanup = function (t, seed, peer, server) {
  server.close()
  peer.destroy(function () {
    peer.remove(function () {
      seed.destroy(function () {
        t.end()
      })
    })
  })
}

var transfers = function (peerMode, seedMode, encrypted, connections, chunkSize) {
  test(peerMode + ' peer downloads from ' + seedMode + ' seed', function (t) {
    createSeed(seedMode, function (seed) {
      createProxy(chunkSize || 65536, function (server, sent) {
        var peer = create(peerMode)
        var wires = []
        peer.on('wire', function (wire) { wires.push(wire) })
        seed.on('wire', function (wire) {
          t.equal(wire.encrypted, encrypted, 'seed should see the encryption state')
          wire.unchoke()
        })
        download(peer, function (buf) {
          t.ok(buf.equals(expected), 'should download the file')
          t.equal(wires.length, 1)
          t.equal(wires[0].encrypted, encrypted, 'peer should see the encryption state')
          t.equal(sent.length, connections, 'should use ' + connections + ' connection(s)')
          t.equal(sent[sent.length - 1].indexOf(HEADER) === -1, encrypted, 'traffic should match')
          cleanup(t, seed, peer, server)
        })
        peer.connect('127.0.0.1:' + PROXY_PORT)
      })
    })
  })
}

var refuses = function (peerMode, seedMode) {
  test(peerMode + ' peer does not connect to ' + seedMode + ' seed', function (t) {
    createSeed(seedMode, function (seed) {
      createProxy(65536, function (server, sent) {
        var peer = create(peerMode)
        var fail = function () { t.fail('should not get a wire') }
        peer.on('wire', fail)
        seed.on('wire', fail)
        peer.connect('127.0.0.1:' + PROXY_PORT)
        setTimeout(function () {
          t.equal(sent.length, 1, 'should try once')
          t.equal(peer.swarm.connections.length, 0, 'should close the connection')
          t.equal(Object.keys(peer.swarm._peers).length, 0, 'should forget the peer')
          cleanup(t, seed, peer, server)
        }, 1000)
      })
    })
  })
}

transfers('disabled', 'disabled', false, 1)
transfers('disabled', 'enabled', false, 1)
transfers('enabled', 'enabled', true, 1)
transfers('enabled', 'required', true, 1)
transfers('required', 'enabled', true, 1)
transfers('required', 'required', true, 1)
transfers('required', 'required', true, 1, 7) // handshake split in tiny chunks
transfers('enabled', 'disabled', false, 2) // falls back
refuses('required', 'disabled')
refuses('disabled', 'required')

test('enabled peer falls back when the other side never answers', function (t) {
  var sockets = []
  var peer
  var server = net.createServer(function (socket) {
    sockets.push(socket)
    socket.on('error', function () {})
    socket.once('data', function (buf) {
      var plain = buf.toString('binary').indexOf(HEADER) === 1
      if (sockets.length === 1) return t.notOk(plain, 'should try encryption first')
      t.ok(plain, 'should retry in plaintext')
      peer.destroy(function () {
        server.close()
        sockets.forEach(function (socket) { socket.destroy() })
        t.end()
      })
    })
  })
  server.listen(PROXY_PORT, function () {
    peer = create('enabled')
    peer.swarm.encryptionTimeout = 200
    peer.connect('127.0.0.1:' + PROXY_PORT)
  })
})

test('disconnecting during the handshake does not fall back', function (t) {
  var count = 0
  var server = net.createServer(function (socket) {
    count++
    socket.on('error', function () {})
    socket.once('data', function () {
      peer.disconnect('127.0.0.1:' + PROXY_PORT)
      setTimeout(function () {
        t.equal(count, 1, 'should not reconnect')
        t.equal(peer.swarm.connections.length, 0, 'should close the connection')
        peer.destroy(function () {
          server.close()
          t.end()
        })
      }, 300)
    })
  })
  var peer = create('enabled')
  server.listen(PROXY_PORT, function () {
    peer.connect('127.0.0.1:' + PROXY_PORT)
  })
})

test('garbage does not break the seed', function (t) {
  createSeed('enabled', function (seed) {
    var socket = net.connect(SEED_PORT, '127.0.0.1')
    var garbage = []
    while (garbage.length < 2000) garbage.push(garbage.length * 7 % 251)
    socket.on('error', function () {})
    socket.resume()
    socket.write(bufferFrom(garbage))
    socket.on('close', function () {
      t.equal(seed.swarm.wires.length, 0, 'should drop the connection')
      seed.destroy(function () {
        t.end()
      })
    })
  })
})

// Runs both sides of a handshake
var handshake = function (connectOpts, acceptOpts, cb) {
  var server = net.createServer(function (socket) {
    socket.on('error', function () {})
    mse.accept(socket, {candidates: function () { return [acceptOpts] }}, function (err, session) {
      server.close()
      cb(err, session)
      socket.destroy()
    })
  })
  server.listen(PROXY_PORT, function () {
    var socket = net.connect(PROXY_PORT, '127.0.0.1')
    socket.on('error', function () {})
    mse.connect(socket, connectOpts, function () {})
  })
}

test('initial payload is decrypted', function (t) {
  handshake({infoHash: infoHash, payload: bufferFrom('hello')}, {infoHash: infoHash}, function (err, session) {
    t.notOk(err)
    t.equal(session.payload.toString(), 'hello')
    t.ok(session.encrypted)
    t.ok(session.infoHash.equals(infoHash))
    t.end()
  })
})

test('unknown info hash is rejected', function (t) {
  var other = bufferFrom('ef330b39f4801d25b4245212e75a38634bfc856e', 'hex')
  handshake({infoHash: infoHash}, {infoHash: other}, function (err) {
    t.ok(err && /unknown info hash/.test(err.message))
    t.end()
  })
})

test('option is validated', function (t) {
  t.throws(function () { create('sometimes') })
  var modes = [[undefined, 'disabled'], [false, 'disabled'], [true, 'enabled'], ['required', 'required']]
  modes.forEach(function (mode) {
    var engine = create(mode[0])
    t.equal(engine.swarm.encryption, mode[1])
    engine.destroy()
  })
  t.end()
})
