// One Apple Virtualization VM per run. The guest has no virtual network card.
import Foundation
import Virtualization

/// Construct the Linux machine from a private disk clone and three explicit shares.
func machine(_ args: [String]) throws -> VZVirtualMachine {
    guard VZVirtualMachine.isSupported, VZLinuxRosettaDirectoryShare.availability == .installed else {
        throw Failure("Apple virtualization and Linux Intel translation must be available")
    }
    let config = VZVirtualMachineConfiguration()
    config.cpuCount = Int(args[3]) ?? 0
    config.memorySize = (UInt64(args[4]) ?? 0) * 1024 * 1024
    let loader = VZLinuxBootLoader(kernelURL: URL(fileURLWithPath: args[1]))
    loader.commandLine = "console=hvc0 root=/dev/vda rootfstype=ext4 rw rootwait init=/init quiet panic=1"
    config.bootLoader = loader
    config.storageDevices = [VZVirtioBlockDeviceConfiguration(attachment:
        try VZDiskImageStorageDeviceAttachment(url: URL(fileURLWithPath: args[2]), readOnly: false))]
    let console = VZVirtioConsoleDeviceSerialPortConfiguration()
    console.attachment = VZFileHandleSerialPortAttachment(fileHandleForReading: nil,
                                                           fileHandleForWriting: .standardError)
    config.serialPorts = [console]
    config.entropyDevices = [VZVirtioEntropyDeviceConfiguration()]
    config.networkDevices = []
    config.socketDevices = [VZVirtioSocketDeviceConfiguration()]
    let translator = VZVirtioFileSystemDeviceConfiguration(tag: "rosetta")
    translator.share = try VZLinuxRosettaDirectoryShare()
    var shares = [translator]
    for (i, tag) in ["bundle", "state", "files"].enumerated() {
        let device = VZVirtioFileSystemDeviceConfiguration(tag: tag)
        let dir = VZSharedDirectory(url: URL(fileURLWithPath: args[5+i]), readOnly: tag == "bundle")
        device.share = VZSingleDirectoryShare(directory: dir)
        shares.append(device)
    }
    config.directorySharingDevices = shares
    try config.validate()
    return VZVirtualMachine(configuration: config)
}

/// Report startup failures on stderr for aex.
struct Failure: Error, CustomStringConvertible {
    let description: String
    /// Store the failed startup condition.
    init(_ reason: String) { description = reason }
}

/// Open a Unix socket relative to the helper's per-run, owner-only working directory.
func endpoint(_ name: String, listening: Bool) throws -> Int32 {
    var address = sockaddr_un()
    address.sun_family = sa_family_t(AF_UNIX)
    address.sun_len = UInt8(MemoryLayout<sockaddr_un>.size)
    let size = socklen_t(address.sun_len)
    withUnsafeMutableBytes(of: &address.sun_path) { $0.copyBytes(from: name.utf8) }
    let fd = socket(AF_UNIX, SOCK_STREAM, 0)
    let result = withUnsafePointer(to: &address) {
        $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
            listening ? bind(fd, $0, size) : connect(fd, $0, size)
        }
    }
    guard result == 0, !listening || listen(fd, 32) == 0 else {
        close(fd)
        throw Failure("Could not open \(name)")
    }
    return fd
}

/// Copy a stream with backpressure. Only the forwarding workers may block.
func copyStream(_ src: Int32, _ dst: Int32) {
    var buffer = [UInt8](repeating: 0, count: 64 * 1024)
    defer { shutdown(dst, SHUT_WR) }
    while true {
        let count = read(src, &buffer, buffer.count)
        if count <= 0 { return }
        var written = 0
        while written < count {
            let n = buffer.withUnsafeBytes { write(dst, $0.baseAddress! + written, count - written) }
            if n <= 0 { return }
            written += n
        }
    }
}

/// Hold the VZ connection until both sides have finished.
func relay(_ fd: Int32, _ connection: VZVirtioSocketConnection) {
    let guest = connection.fileDescriptor
    _ = fcntl(guest, F_SETFL, fcntl(guest, F_GETFL) & ~O_NONBLOCK)
    let group = DispatchGroup()
    let workers = DispatchQueue.global(qos: .userInitiated)
    workers.async(group: group) { copyStream(fd, guest) }
    workers.async(group: group) { copyStream(guest, fd) }
    group.notify(queue: .main) {
        close(fd)
        connection.close()
    }
}

/// Only guest-initiated traffic to this port can reach the host's model broker.
final class Broker: NSObject, VZVirtioSocketListenerDelegate {
    /// Only the broker socket accepts a guest dial.
    func listener(_ listener: VZVirtioSocketListener, shouldAcceptNewConnection connection: VZVirtioSocketConnection,
                  from socketDevice: VZVirtioSocketDevice) -> Bool {
        guard let fd = try? endpoint("model", listening: false) else { return false }
        relay(fd, connection)
        return true
    }
}

/// Accept local connections in the private directory and dial one fixed guest port.
func expose(_ name: String, _ port: UInt32, _ device: VZVirtioSocketDevice) throws -> DispatchSourceRead {
    let socket = try endpoint(name, listening: true)
    let source = DispatchSource.makeReadSource(fileDescriptor: socket, queue: .main)
    source.setEventHandler {
        let fd = accept(socket, nil, nil)
        if fd < 0 { return }
        device.connect(toPort: port) { result in
            switch result {
            case .success(let connection): relay(fd, connection)
            case .failure: close(fd)
            }
        }
    }
    source.resume()
    return source
}

/// Terminate the helper on a guest stop, a boot error, or loss of the aex parent.
final class Lifecycle: NSObject, VZVirtualMachineDelegate {
    var endpoints = [DispatchSourceRead]()
    let broker = Broker()
    let listener = VZVirtioSocketListener()
    /// Leave when the guest powers off.
    func guestDidStop(_ virtualMachine: VZVirtualMachine) { exit(0) }
    /// Pass a VM failure to the launching process.
    func virtualMachine(_ virtualMachine: VZVirtualMachine, didStopWithError error: Error) {
        fatal(error)
    }
    /// Publish control and Portal, and attach the only outgoing route.
    func start(_ vm: VZVirtualMachine) throws {
        guard let device = vm.socketDevices.first as? VZVirtioSocketDevice else {
            throw Failure("No virtio socket device")
        }
        listener.delegate = broker
        device.setSocketListener(listener, forPort: 3003)
        endpoints = try [expose("control", 3001, device), expose("portal", 3002, device)]
    }
}

/// A boot failure must never select a less restrictive backend.
func fatal(_ error: Error) -> Never {
    FileHandle.standardError.write(Data("Apple VM failed: \(error)\n".utf8))
    exit(1)
}

guard CommandLine.arguments.count == 8 else { exit(2) }
signal(SIGPIPE, SIG_IGN)
let lifecycle = Lifecycle()
let vm: VZVirtualMachine
do { vm = try machine(CommandLine.arguments) } catch { fatal(error) }
vm.delegate = lifecycle
FileHandle.standardInput.readabilityHandler = { handle in
    if handle.availableData.isEmpty { exit(0) }
}
vm.start { result in
    do {
        try result.get()
        try lifecycle.start(vm)
    } catch { fatal(error) }
}
dispatchMain()
