import SwiftUI

struct OrdersView: View {
    @EnvironmentObject var api: APIClient
    @State private var orders: [Order] = []
    @State private var command = ""
    @State private var pilot = ""
    @State private var result = ""
    @State private var sending = false

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    VStack(alignment: .leading, spacing: 8) {
                        Text("Novo pedido")
                            .font(.headline)
                        TextField("Comando para o piloto", text: $command)
                            .textFieldStyle(.roundedBorder)
                        TextField("Piloto (opcional)", text: $pilot)
                            .textFieldStyle(.roundedBorder)
                        Button {
                            Task { await send() }
                        } label: {
                            HStack {
                                if sending { ProgressView().tint(.white) }
                                Text(sending ? "Enviando…" : "Enviar")
                            }
                            .frame(maxWidth: .infinity)
                        }
                        .buttonStyle(.borderedProminent)
                        .tint(FarolTheme.cyan)
                        .disabled(command.trimmingCharacters(in: .whitespaces).isEmpty || sending)
                        if !result.isEmpty {
                            Text(result)
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                    }
                    .padding(14)
                    .background(FarolTheme.surface, in: RoundedRectangle(cornerRadius: 16))

                    Text("Recentes")
                        .font(.headline)
                    if orders.isEmpty {
                        Text("Nenhum pedido ainda.")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    } else {
                        ForEach(orders) { order in
                            HStack(alignment: .top, spacing: 10) {
                                Circle()
                                    .fill(FarolTheme.purple)
                                    .frame(width: 7, height: 7)
                                    .padding(.top, 6)
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(order.title)
                                        .font(.body)
                                    HStack(spacing: 8) {
                                        if let status = order.status {
                                            Text(status)
                                                .font(.caption2.weight(.semibold))
                                                .foregroundStyle(FarolTheme.cyan)
                                        }
                                        if let date = order.createdAt {
                                            Text(date)
                                                .font(.caption2)
                                                .foregroundStyle(.secondary)
                                        }
                                    }
                                }
                                Spacer()
                            }
                            .padding(.vertical, 6)
                        }
                    }
                }
                .padding()
            }
            .navigationTitle("Pedidos")
            .refreshable { await load() }
            .task { await load() }
        }
    }

    @MainActor private func load() async {
        orders = await api.orders()
    }

    @MainActor private func send() async {
        sending = true
        result = await api.sendCommand(command, pilot: pilot)
        if result.hasPrefix("Enviado") || result == "OK" {
            command = ""
            await load()
        }
        sending = false
    }
}
