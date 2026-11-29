import SwiftUI

struct SettingsView: View {
    @EnvironmentObject var api: APIClient
    @State private var status = ""
    @State private var apnsToken = ""
    @State private var testing = false

    var body: some View {
        NavigationStack {
            Form {
                Section("Servidor") {
                    TextField("IP ou URL do Farol", text: $api.serverURL)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .keyboardType(.URL)
                    SecureField("Token Bearer", text: $api.token)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                    Button("Salvar") {
                        api.saveCredentials()
                        status = "Credenciais salvas no Keychain."
                    }
                    Button {
                        Task { await test() }
                    } label: {
                        HStack {
                            if testing { ProgressView().tint(FarolTheme.cyan) }
                            Text("Testar conexão")
                        }
                    }
                    .disabled(testing)
                    if !status.isEmpty {
                        Text(status)
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                }

                Section("Notificações") {
                    TextField("APNs device token (opcional)", text: $apnsToken)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                    Button("Registrar push") {
                        Task {
                            status = await api.registerAPNs(deviceToken: apnsToken)
                        }
                    }
                    .disabled(apnsToken.trimmingCharacters(in: .whitespaces).isEmpty)
                }

                Section("Sobre") {
                    LabeledContent("App", value: "Farol")
                    LabeledContent("Versão", value: "0.1.0")
                    LabeledContent("Malha", value: api.isOffline ? "Offline" : "Pronta")
                }
            }
            .navigationTitle("Ajustes")
        }
    }

    @MainActor private func test() async {
        testing = true
        let ok = await api.health()
        status = ok ? "Conectado ao Farol." : "Falha: \(api.lastError ?? "sem resposta")"
        testing = false
    }
}
