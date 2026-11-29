import Foundation
import UIKit

enum APIError: LocalizedError {
    case invalidURL
    case unauthorized(String)
    case status(Int)
    case decode(String)
    case offline(String)

    var errorDescription: String? {
        switch self {
        case .invalidURL:
            return "Servidor inválido. Use IP ou URL do PWA Farol."
        case .unauthorized(let detail):
            return "Token recusado: \(detail)"
        case .status(let code):
            return "HTTP \(code)"
        case .decode(let detail):
            return "Resposta inesperada: \(detail)"
        case .offline(let detail):
            return "Sem conexão: \(detail)"
        }
    }
}

@MainActor
final class APIClient: ObservableObject {
    @Published var serverURL: String
    @Published var token: String
    @Published var isOffline = false
    @Published var lastError: String?

    private let session = URLSession.shared
    private let tokenAccount = "farol.token"

    init() {
        serverURL = UserDefaults.standard.string(forKey: "farol.server") ?? ""
        token = Keychain.read(tokenAccount) ?? ""
    }

    var baseURL: URL? {
        var raw = serverURL.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !raw.isEmpty else { return nil }
        if !raw.hasPrefix("http://") && !raw.hasPrefix("https://") {
            raw = "http://" + raw
        }
        return URL(string: raw)
    }

    func saveCredentials() {
        UserDefaults.standard.set(serverURL, forKey: "farol.server")
        Keychain.save(token, account: tokenAccount)
        lastError = nil
    }

    func health() async -> Bool {
        guard let url = baseURL?.appendingPathComponent("health") else { return false }
        do {
            let (_, response) = try await session.dataTask(for: URLRequest(url: url))
            let ok = (response as? HTTPURLResponse)?.statusCode == 200
            isOffline = !ok
            if !ok { lastError = "Servidor fora do ar" }
            return ok
        } catch {
            isOffline = true
            lastError = error.localizedDescription
            return false
        }
    }

    func pilots() async -> [Pilot] {
        do {
            return try await request("pilotos")
        } catch {
            return []
        }
    }

    func orders() async -> [Order] {
        do {
            return try await request("pedidos")
        } catch {
            return []
        }
    }

    func projects() async -> [Project] {
        do {
            return try await request("projects/list")
        } catch {
            return []
        }
    }

    func sendCommand(_ command: String, pilot: String?) async -> String {
        struct Reply: Decodable {
            let ok: Bool?
            let message: String?
            let error: String?
        }
        do {
            var payload: [String: String] = ["cmd": command, "key": token]
            if let pilot, !pilot.isEmpty { payload["piloto"] = pilot }
            let body = try JSONEncoder().encode(payload)
            let reply: Reply = try await request("add", method: "POST", body: body)
            if let error = reply.error { return "Erro: \(error)" }
            return reply.message ?? "Enviado"
        } catch {
            return "Erro: \(error.localizedDescription)"
        }
    }

    func chat(_ prompt: String) async -> String {
        guard let url = baseURL?.appendingPathComponent("api/chat") else {
            return APIError.invalidURL.localizedDescription
        }
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        if !token.isEmpty { request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
        request.httpBody = try? JSONEncoder().encode(["prompt": prompt, "stream": false])
        do {
            let (data, response) = try await session.dataTask(for: request)
            let code = (response as? HTTPURLResponse)?.statusCode ?? 0
            guard (200..<300).contains(code) else { return "HTTP \(code)" }
            isOffline = false
            return String(data: data, encoding: .utf8) ?? "Sem resposta"
        } catch {
            isOffline = true
            return "Erro: \(error.localizedDescription)"
        }
    }

    func registerAPNs(deviceToken: String) async -> String {
        struct Reply: Decodable {
            let ok: Bool?
            let error: String?
        }
        do {
            let payload = ["token": token, "apns": deviceToken, "device": UIDevice.current.name]
            let reply: Reply = try await request("apns/register", method: "POST", body: try JSONEncoder().encode(payload))
            if let error = reply.error { return "Erro: \(error)" }
            return "Push registrado"
        } catch {
            return "Erro: \(error.localizedDescription)"
        }
    }

    private func request<T: Decodable>(
        _ path: String,
        method: String = "GET",
        body: Data? = nil
    ) async throws -> T {
        guard let url = baseURL?.appendingPathComponent(path) else { throw APIError.invalidURL }
        var request = URLRequest(url: url)
        request.httpMethod = method
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        if !token.isEmpty { request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
        request.httpBody = body
        do {
            let (data, response) = try await session.dataTask(for: request)
            let code = (response as? HTTPURLResponse)?.statusCode ?? 0
            isOffline = false
            guard (200..<300).contains(code) else {
                if code == 401 { throw APIError.unauthorized(String(data: data, encoding: .utf8) ?? "") }
                throw APIError.status(code)
            }
            do {
                return try JSONDecoder().decode(T.self, from: data)
            } catch {
                throw APIError.decode(error.localizedDescription)
            }
        } catch let error as APIError {
            lastError = error.localizedDescription
            throw error
        } catch {
            isOffline = true
            lastError = error.localizedDescription
            throw APIError.offline(error.localizedDescription)
        }
    }
}
