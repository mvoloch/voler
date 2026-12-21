# Voler

[English](README.md) · **Português**

Salve tudo sem culpa. Leia só o que importa.

O Voler é uma caixa de entrada de leitura que roda no seu servidor, com uma IA que avalia cada link salvo: vale o seu tempo, e para qual dos seus projetos? Você compartilha links pelo celular ou usa o clique direito no navegador. O Voler lê cada um, separa por assunto e data, e dá um veredito (**vale ler**, **talvez**, **pode pular**) com o motivo em uma linha e um próximo passo concreto.

> Situação: versão inicial. Funciona de ponta a ponta numa única máquina. A interface usa `UI_LANG` (`en` ou `pt-BR`). O Compose usa inglês por padrão. [Veja como usar português só no servidor e na tela](DEPLOY.md#language-per-installation). Sem essa opção, o servidor segue `APP_LANG`, que define as categorias padrão e os textos da IA. Contribuições são bem-vindas.

## O que ele faz

- **Salva de qualquer lugar.** Menu Compartilhar do Android (app instalável pelo navegador), Atalho no iPhone e iPad, extensão para Chrome e Edge com clique direito, bookmarklet, qualquer agente de IA via MCP, ou HTTP simples. Encaminhe qualquer email para o endereço do seu Voler. No Windows, **Enviar para > Voler** no Explorador de Arquivos e um atalho para a área de transferência (Ctrl+Alt+V) funcionam a partir de qualquer app. Links, posts, prints e arquivos: PDF, Word, PowerPoint e conversas exportadas do WhatsApp, até 50 MB, guardados no seu servidor com um extrato na lista.
- **Organiza sozinho.** Assunto, subdivisão, tipo, tempo de leitura, data de publicação, tags e um resumo de uma linha.
- **Avalia para os seus projetos.** Você descreve cada projeto em duas linhas. Cada link recebe uma nota por projeto, um veredito e uma ação, por exemplo "testar esta variável no projeto X".
- **Vira ação.** Um plano de ação por item: o que importa, onde usar em cada projeto, próximos passos, uma tarefa pronta e ações com um toque: compartilhar, perguntar ao Claude ou ao ChatGPT, ou passar para um dos seus agentes de IA, que responde no próprio item.
- **Ler agora.** Escolhe os três melhores itens para o tempo que você tem: 5, 15 ou 30 minutos.
- **Curador semanal.** Um agente arruma os assuntos, escreve as descrições que o classificador reaproveita e manda um resumo curto. Toda mudança fica no histórico e pode ser desfeita; links que você moveu à mão ficam onde estão.
- **Sites com login, sem entregar senhas.** A extensão do navegador envia o texto da aba em que você já está logado; no celular, compartilhe um print e o Claude lê a imagem. Um contêiner opcional, o leitor automático, pode abrir esses links num navegador próprio já logado (leia antes os riscos em [READER.md](READER.md), em inglês).
- **Conecta seus assistentes.** Servidor MCP, especificação OpenAPI para Actions do ChatGPT, webhooks assinados e uma chave de API por assistente. Veja [INTEGRATIONS.md](INTEGRATIONS.md), em inglês.

## Começo rápido

Requisitos: uma máquina Linux ou VPS com Docker. A [chave de API da Anthropic](https://console.anthropic.com) é opcional; sem ela, a separação usa palavras-chave e não há vereditos.

```bash
git clone https://github.com/mvoloch/voler.git && cd voler
./setup.sh               # pergunta o idioma, o endereço público e a chave de API; gera as chaves
docker compose up -d     # http://127.0.0.1:8080
```

Depois, publique com HTTPS (Cloudflare Tunnel, Tailscale Funnel ou proxy reverso) para os celulares poderem compartilhar. Entre com a chave longa que o `setup.sh` mostrou e crie uma senha mais curta na aba **Mais**. A chave do Claude também pode ser colada ali. Guia completo, em inglês: [DEPLOY.md](DEPLOY.md).

## Custo

O padrão é pensado para sair barato: Claude Haiku para separar, Claude Sonnet para avaliar e curar, curador uma vez por semana. Estimativa para 40 links por mês: US$ 3 a 5. É uma estimativa, não uma medição. Os modelos podem ser trocados por tarefa.

## Como é feito

Node.js 22 sem framework web, um único arquivo de dados em JSON (para backup, basta copiar), front-end em JavaScript puro, Playwright para o leitor opcional. Veja `src/` e os testes em `test/` (`npm test`).

## Segurança

- Um único usuário. Você entra com a chave longa (`APP_TOKEN`) ou com a senha criada na aba **Mais**. Depois de 5 tentativas erradas do mesmo IP, esse endereço fica bloqueado por 15 minutos.
- A extensão do navegador entra com a sua senha e recebe uma credencial própria, uma por navegador. Ela só pode listar e salvar links, e você pode revogá-la na aba **Mais**. Cada servidor oferece a sua cópia da extensão em `/extension.zip`.
- Cada assistente tem a própria chave em `CLIENT_TOKENS` e não pode excluir, exportar nem rodar o agente.
- A senha é guardada só como hash scrypt com sal. O hash da senha, a chave do Claude colada no app e as credenciais da extensão ficam em `secrets.json`, separados do arquivo de dados.
- O servidor não busca endereços da sua rede interna (localhost, 10.x, 192.168.x, metadados da nuvem), nem depois de redirecionamentos. O texto das páginas é tratado como dado não confiável.
- Limite conhecido: qualquer site pode abrir `/share?url=...` num navegador em que você está logado e adicionar um link à sua lista. Não consegue ler nem apagar nada.

## Privacidade

Tudo roda na sua máquina. O texto das páginas e os prints que você salva vão para a API da Anthropic para separar e avaliar. Nada mais sai do seu servidor, a não ser que você configure webhooks ou assistentes.

## Como contribuir

Veja [CONTRIBUTING.md](CONTRIBUTING.md), em inglês. Para avisar de um problema de segurança, siga [SECURITY.md](SECURITY.md) em vez de abrir uma issue.

## Licença

[MIT](LICENSE)
