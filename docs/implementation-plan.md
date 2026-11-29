# Plano de implementação

Cada marco termina com uma validação objetiva. O trabalho que manipula o token
continua limitado ao perfil Brave dedicado, à extensão de navegador e ao
GNOME Keyring; login, 2FA e CAPTCHA permanecem exclusivamente manuais.

## Marco 1 — Base local instalável

**Objetivo:** tornar o serviço e a extensão GNOME instaláveis e confiáveis na
sessão do usuário.

- Criar instalador e desinstalador locais, sem privilégios administrativos.
- Instalar/habilitar a unidade `systemd --user` e instalar a extensão GNOME no
  diretório de extensões do usuário.
- Expor um comando de diagnóstico que não leia nem imprima segredos.
- Fazer o serviço reagir imediatamente a uma credencial recém-armazenada, sem
  exigir reinício manual.

**Concluído quando:** uma instalação limpa deixa o serviço ativo, a extensão
habilitável e o diagnóstico confirma socket, permissões e estado sem revelar
credenciais.

## Marco 2 — Reautenticação manual no Brave

**Objetivo:** oferecer uma ação segura que abra o perfil Brave isolado para o
usuário renovar a sessão.

- Configurar um caminho de perfil Brave dedicado por configuração local não
  sensível.
- Fazer a ação **Reautenticar** abrir `https://chatgpt.com/` nesse perfil.
- Manter a ação limitada à abertura do navegador; não preencher credenciais,
  não interagir com 2FA e não solucionar CAPTCHA.

**Concluído quando:** o botão do indicador abre o perfil configurado, o usuário
pode concluir a autenticação manualmente e nenhuma credencial aparece em
processos, logs ou arquivos do projeto.

## Marco 3 — Ponte de token por Native Messaging

**Objetivo:** completar a transferência de uma credencial renovada, com origem
restrita, para o GNOME Keyring.

- Criar a extensão Chromium/Brave mínima, limitada a `chatgpt.com`.
- Definir a origem autorizada real no manifesto do host durante a instalação.
- Validar rigorosamente a mensagem, gravar diretamente no Secret Service e
  acionar uma atualização imediata do serviço.
- Incluir instruções de instalação manual da extensão no perfil isolado.
- Quando o navegador for o Flatpak `com.brave.Browser`, manter o host e o
  manifesto no armazenamento da sandbox e usar `libsecret` do runtime, sem
  `flatpak-spawn --host` ou permissões adicionais.

**Concluído quando:** após o login manual, a extensão transfere o token ao host,
o host não persiste nem registra o valor, e o serviço passa de
`no-credentials`/`expired` para uma consulta imediata.

## Marco 4 — Apresentação de limites

**Objetivo:** mostrar dados de uso compreensíveis e resilientes no menu GNOME.

- Mapear a resposta atual para limites principais, consumo/restante e horário
  de redefinição, preservando somente campos permitidos.
- Formatar porcentagens e horários no locale do usuário.
- Exibir estados de cache desatualizado, indisponibilidade e sessão expirada
  com ações adequadas.
- Continuar tolerando campos ausentes e alterações de formato da API interna.

**Concluído quando:** com fixtures representativas, o menu exibe valores
legíveis; com dados incompletos, ele não falha nem mostra dados sensíveis.

## Marco 5 — Qualidade, empacotamento e validação final

**Objetivo:** tornar a solução repetível e verificável antes do uso diário.

- Adicionar testes para sanitização, IPC, backoff, host Native Messaging e
  formatação.
- Validar as versões GNOME Shell declaradas e a unidade systemd.
- Documentar atualização, remoção, recuperação de falhas e limitações do
  endpoint interno.
- Executar o roteiro manual de ponta a ponta com uma conta já autenticada,
  sem registrar a credencial nem a resposta bruta.

**Concluído quando:** testes automatizados aplicáveis passam, a instalação e
remoção são reproduzíveis, e o roteiro ponta a ponta é aprovado manualmente.

## Ordem de execução

Os marcos devem ser realizados em ordem. O Marco 1 é o próximo: ele fornece a
instalação e o gatilho local usados pelos Marcos 2 e 3. O Marco 3 só pode ser
considerado concluído quando houver uma extensão Brave instalada com uma origem
real autorizada; placeholders não são uma configuração válida.
