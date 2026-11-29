import SwiftUI

struct PilotsView: View {
    @EnvironmentObject var api: APIClient
    @State private var pilots: [Pilot] = []
    @State private var loading = true
    @State private var query = ""

    private var filtered: [Pilot] {
        guard !query.isEmpty else { return pilots }
        return pilots.filter { pilot in
            pilot.title.localizedCaseInsensitiveContains(query) || pilot.subtitle.localizedCaseInsensitiveContains(query)
        }
    }

    var body: some View {
        NavigationStack {
            Group {
                if loading && pilots.isEmpty {
                    ProgressView("Procurando pilotos…")
                        .tint(FarolTheme.cyan)
                } else if filtered.isEmpty {
                    ContentUnavailableView(
                        "Nenhum piloto",
                        systemImage: "display.trianglebadge.exclamationmark",
                        description: Text("Configure o servidor Farol em Ajustes.")
                    )
                } else {
                    List(filtered) { pilot in
                        HStack(spacing: 12) {
                            Circle()
                                .fill(pilot.online == true ? FarolTheme.green : FarolTheme.red)
                                .frame(width: 9, height: 9)
                            VStack(alignment: .leading, spacing: 2) {
                                Text(pilot.title)
                                    .font(.headline)
                                if !pilot.subtitle.isEmpty {
                                    Text(pilot.subtitle)
                                        .font(.caption)
                                        .foregroundStyle(.secondary)
                                }
                            }
                            Spacer()
                            if let role = pilot.role {
                                Text(role)
                                    .font(.caption2.weight(.semibold))
                                    .foregroundStyle(FarolTheme.cyan)
                            }
                        }
                        .padding(.vertical, 4)
                    }
                    .listStyle(.insetGrouped)
                }
            }
            .navigationTitle("Farol")
            .searchable(text: $query, prompt: "Filtrar pilotos")
            .toolbar {
                Button {
                    Task { await load() }
                } label: {
                    Image(systemName: "arrow.triangle.2.circlepath")
                }
            }
            .refreshable { await load() }
            .task { await load() }
        }
    }

    @MainActor private func load() async {
        loading = true
        pilots = await api.pilots()
        loading = false
    }
}
