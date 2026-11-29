import Foundation

struct Pilot: Codable, Identifiable {
    var id: String { rawID ?? host ?? name ?? "pilot-\(UUID().uuidString)" }
    let name: String?
    let host: String?
    let online: Bool?
    let role: String?
    let version: String?
    let rawID: String?

    enum CodingKeys: String, CodingKey {
        case name, host, online, role, version
        case rawID = "id"
    }

    var title: String { name ?? host ?? "Piloto" }
    var subtitle: String { host ?? role ?? version ?? "" }
}

struct Order: Codable, Identifiable {
    var id: String { rawID ?? UUID().uuidString }
    let cmd: String?
    let status: String?
    let createdAt: String?
    let rawID: String?

    enum CodingKeys: String, CodingKey {
        case cmd, status
        case createdAt = "created_at"
        case rawID = "id"
    }

    var title: String { cmd ?? "Comando" }
}

struct Project: Codable, Identifiable {
    var id: String { rawID ?? name ?? UUID().uuidString }
    let name: String?
    let directory: String?
    let rawID: String?

    enum CodingKeys: String, CodingKey {
        case name, directory
        case rawID = "id"
    }

    var title: String { name ?? directory ?? "Projeto" }
}

struct ChatMessage: Identifiable {
    let id = UUID()
    let role: Role
    let text: String

    enum Role {
        case user
        case farol
    }
}
