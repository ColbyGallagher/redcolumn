// Signs a digest with a private key in the macOS Keychain, for apps/desktop/src/osStore.ts.
//
//   keychain-sign <sha1 of the certificate, 40 lowercase hex> <SHA-256|SHA-384|SHA-512> [keychain file]
//
// The digest comes in on stdin and the signature goes out on stdout: PKCS#1 v1.5 for an RSA key,
// a DER ECDSA-Sig-Value for an EC key. The key never leaves the Keychain (or the smart card the
// Keychain reaches through CryptoTokenKit); macOS may ask the person to allow it, or for the card's
// PIN. It does nothing else: no listing, no export. The keychain file is for tests (a temporary
// keychain); the app always searches the person's own keychains.
//
// Exit codes: 0 signed, 2 no such identity, 3 cancelled by the person, 4 key type not supported,
// 64 bad arguments, 1 anything else (with a message on stderr: never the digest or anything of a key).
import CryptoKit
import Foundation
import Security

func fail(_ code: Int32, _ message: String) -> Never {
    FileHandle.standardError.write(Data((message + "\n").utf8))
    exit(code)
}

let args = CommandLine.arguments
guard args.count == 3 || args.count == 4 else { fail(64, "usage: keychain-sign <sha1> <hash> [keychain]") }
let wanted = args[1]
// ASCII bytes only: Character.isHexDigit would also take full-width digits.
guard wanted.utf8.count == 40, wanted.utf8.allSatisfy({ "0123456789abcdef".utf8.contains($0) }) else { fail(64, "bad certificate hash") }
let digestLength: Int
let rsaAlgorithm: SecKeyAlgorithm
let ecAlgorithm: SecKeyAlgorithm
switch args[2] {
case "SHA-256": (digestLength, rsaAlgorithm, ecAlgorithm) = (32, .rsaSignatureDigestPKCS1v15SHA256, .ecdsaSignatureDigestX962SHA256)
case "SHA-384": (digestLength, rsaAlgorithm, ecAlgorithm) = (48, .rsaSignatureDigestPKCS1v15SHA384, .ecdsaSignatureDigestX962SHA384)
case "SHA-512": (digestLength, rsaAlgorithm, ecAlgorithm) = (64, .rsaSignatureDigestPKCS1v15SHA512, .ecdsaSignatureDigestX962SHA512)
default: fail(64, "bad hash")
}
if args.count == 4 && !args[3].hasPrefix("/") { fail(64, "the keychain file needs a full path") }

// At most one byte more than the digest is read, so that too much input is refused without being kept.
var digest = Data()
while digest.count <= digestLength {
    let chunk: Data?
    do { chunk = try FileHandle.standardInput.read(upToCount: digestLength + 1 - digest.count) } catch { fail(1, "cannot read the digest") }
    guard let chunk, !chunk.isEmpty else { break }
    digest.append(chunk)
}
guard digest.count == digestLength else { fail(64, "the digest is not \(digestLength) bytes") }

var query: [String: Any] = [
    kSecClass as String: kSecClassIdentity,
    kSecMatchLimit as String: kSecMatchLimitAll,
    kSecReturnRef as String: true,
]
if args.count == 4 {
    var keychain: SecKeychain?
    guard SecKeychainOpen(args[3], &keychain) == errSecSuccess, let keychain else { fail(1, "cannot open the keychain") }
    query[kSecMatchSearchList as String] = [keychain]
}
var found: CFTypeRef?
let status = SecItemCopyMatching(query as CFDictionary, &found)
if status == errSecItemNotFound { fail(2, "no identities") }
guard status == errSecSuccess, let identities = found as? [SecIdentity] else { fail(1, "keychain search failed: \(status)") }

let hex = { (data: Data) in data.map { String(format: "%02x", $0) }.joined() }
let identity = identities.first { identity in
    var certificate: SecCertificate?
    guard SecIdentityCopyCertificate(identity, &certificate) == errSecSuccess, let certificate else { return false }
    // SHA-1 is only how `security` names a certificate, not something trust rests on.
    return hex(Data(Insecure.SHA1.hash(data: SecCertificateCopyData(certificate) as Data))) == wanted
}
guard let identity else { fail(2, "no identity with that certificate") }
var key: SecKey?
guard SecIdentityCopyPrivateKey(identity, &key) == errSecSuccess, let key else { fail(2, "the identity has no private key") }

let type = (SecKeyCopyAttributes(key) as? [String: Any])?[kSecAttrKeyType as String] as? String
let algorithm: SecKeyAlgorithm
if type == (kSecAttrKeyTypeRSA as String) {
    algorithm = rsaAlgorithm
} else if type == (kSecAttrKeyTypeECSECPrimeRandom as String) {
    algorithm = ecAlgorithm
} else {
    fail(4, "the key is neither RSA nor EC")
}
guard SecKeyIsAlgorithmSupported(key, .sign, algorithm) else { fail(4, "the key cannot sign that way") }
var error: Unmanaged<CFError>?
guard let signature = SecKeyCreateSignature(key, algorithm, digest as CFData, &error) as Data? else {
    // Only the error's number is written: its description can name the key.
    let number = error.map { CFErrorGetCode($0.takeRetainedValue()) }
    if number == Int(errSecUserCanceled) { fail(3, "cancelled") }
    fail(1, "signing failed: \(number.map(String.init) ?? "unknown")")
}
FileHandle.standardOutput.write(signature)
