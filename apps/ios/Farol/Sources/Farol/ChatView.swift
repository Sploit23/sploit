import SwiftUI

struct ChatView: View {
    @EnvironmentObject var api: APIClient
    @State private var prompt = ""
    @State private var messages: [ChatMessage] = []
    @State private var busy = false

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                ScrollViewReader { proxy in
                    ScrollView {
                        LazyVStack(alignment: .leading, spacing: 12) {
                            if messages.isEmpty {
                                VStack(spacing: 8) {
                                    Image(systemName: "sparkles")
                                        .font(.system(size: 32))
                                        .foregroundStyle(FarolTheme.purple)
                                    Text("Farol IA")
                                        .font(.title3.weight(.semibold))
                                    Text("Pergunte sobre a malha ou peça uma ação.")
                                        .font(.caption)
                                        .foregroundStyle(.secondary)
                                }
                                .frame(maxWidth: .infinity)
                                .padding(.top, 80)
                            }
                            ForEach(messages) { message in
                                HStack {
                                    if message.role == .user { Spacer(minLength: 40) }
                                    Text(message.text)
                                        .font(.body)
                                        .padding(12)
                                        .background(
                                            message.role == .user ? FarolTheme.cyan.opacity(0.16) : FarolTheme.surface,
                                            in: RoundedRectangle(cornerRadius: 14)
                                        )
                                        .overlay {
                                            RoundedRectangle(cornerRadius: 14)
                                                .stroke(FarolTheme.border)
                                        }
                                    if message.role == .farol { Spacer(minLength: 40) }
                                }
                                .id(message.id)
                            }
                        }
                        .padding()
                    }
                    .onChange(of: messages.count) { _, count in
                        guard count > 0 else { return }
                        withAnimation { proxy.scrollTo(messages[count - 1].id, anchor: .bottom) }
                    }
                }

                HStack(spacing: 8) {
                    TextField("Mensagem", text: $prompt)
                        .textFieldStyle(.roundedBorder)
                    Button {
                        Task { await send() }
                    } label: {
                        Image(systemName: busy ? "ellipsis" : "paperplane.fill")
                    }
                    .buttonStyle(.borderedProminent)
                    .tint(FarolTheme.cyan)
                    .disabled(prompt.trimmingCharacters(in: .whitespaces).isEmpty || busy)
                }
                .padding(12)
                .background(FarolTheme.bg)
            }
            .navigationTitle("IA")
        }
    }

    @MainActor private func send() async {
        let text = prompt.trimmingCharacters(in: .whitespaces)
        guard !text.isEmpty else { return }
        prompt = ""
        messages.append(ChatMessage(role: .user, text: text))
        busy = true
        let reply = await api.chat(text)
        messages.append(ChatMessage(role: .farol, text: reply))
        busy = false
    }
}
