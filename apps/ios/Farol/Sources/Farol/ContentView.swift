import SwiftUI

struct ContentView: View {
    @EnvironmentObject var api: APIClient

    var body: some View {
        TabView {
            PilotsView()
                .tabItem { Label("Pilotos", systemImage: "display.stacked") }
            OrdersView()
                .tabItem { Label("Pedidos", systemImage: "list.bullet.indent") }
            ChatView()
                .tabItem { Label("IA", systemImage: "sparkles") }
            ProjectsView()
                .tabItem { Label("Projetos", systemImage: "folder") }
            SettingsView()
                .tabItem { Label("Ajustes", systemImage: "gearshape") }
        }
        .tint(FarolTheme.cyan)
        .preferredColorScheme(.dark)
        .background(FarolTheme.bg.ignoresSafeArea())
        .overlay(alignment: .top) {
            if api.isOffline {
                Text("Sem sinal · \(api.lastError ?? "servidor offline")")
                    .font(.caption.weight(.semibold))
                    .padding(.horizontal, 12)
                    .padding(.vertical, 6)
                    .background(FarolTheme.red.opacity(0.18), in: Capsule())
                    .foregroundStyle(FarolTheme.red)
                    .padding(.top, 4)
            }
        }
    }
}
