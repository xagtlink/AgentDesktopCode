import Foundation

// Called only via pipes by selected_peer_smoke.py. Never log the decrypted packet.
@main struct PairingProbe {
  static func main() throws {
    let t = try LinkPairing()
    print(t.code, t.mark)
    fflush(stdout)
    guard let code = readLine(), let check = readLine() else { exit(1) }
    guard (try? t.open(code, check:"wrong")) == nil else { exit(2) }
    let data = try t.open(code,check:check)
    guard (try? t.open(code,check:check)) == nil else { exit(3) }
    FileHandle.standardOutput.write(try JSONSerialization.data(withJSONObject:data))
  }
}
