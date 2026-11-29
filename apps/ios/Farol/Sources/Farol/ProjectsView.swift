import SwiftUI

struct ProjectsView: View {
    @EnvironmentObject var api: APIClient
    @State private var projects: [Project] = []
    @State private var loading = true

    var body: some View {
        NavigationStack {
            Group {
                if loading && projects.isEmpty {
                    ProgressView("Carregando projetos…")
                        .tint(FarolTheme.cyan)
                } else if projects.isEmpty {
                    ContentUnavailableView(
                        "Sem projetos",
                        systemImage: "folder.badge.questionmark",
                        description: Text("Cadastre um projeto no painel do Farol.")
                    )
                } else {
                    List(projects) { project in
                        VStack(alignment: .leading, spacing: 3) {
                            Text(project.title)
                                .font(.headline)
                            if let directory = project.directory {
                                Text(directory)
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                                    .lineLimit(1)
                            }
                        }
                        .padding(.vertical, 4)
                    }
                    .listStyle(.insetGrouped)
                }
            }
            .navigationTitle("Projetos")
            .refreshable { await load() }
            .task { await load() }
        }
    }

    @MainActor private func load() async {
        loading = true
        projects = await api.projects()
        loading = false
    }
}
