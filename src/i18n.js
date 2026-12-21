// Server-side language. One instance serves one person, so the language is a server setting:
// APP_LANG=en (default) or APP_LANG=pt-BR. It drives WhatsApp-ready messages and
// the language the AI writes summaries, reasons and digests in.
export const LANGS = ["en", "pt-BR"];
export const LANG = LANGS.includes(process.env.APP_LANG) ? process.env.APP_LANG : "en";
// The interface language does not change topics, messages or generated text.
export const UI_LANG = LANGS.includes(process.env.UI_LANG) ? process.env.UI_LANG : LANG;

const STRINGS = {
  en: {
    languageName: "English",
    manifestDescription: "Save links from Share and read them later, sorted by topic and judged against your projects.",
    other: "Other",
    defaultCategories: ["AI", "Work", "Business & Strategy", "Technology", "Economy & Finance", "Politics & Society", "Health & Wellbeing", "Science", "Logistics & Trade", "Personal", "Other"],
    draftProjectName: "Example: my product",
    draftProjectDescription: "Describe in two lines what the project does and what you are looking for in it right now. Every item is judged against this text.",
    reasonDatedOld: "dated and over a week old",
    reasonDated: "dated, loses value soon",
    reasonForProject: (priority, project) => `${priority} for ${project}`,
    reasonOldest: "waiting the longest",
    priority: { high: "high", medium: "medium", low: "low" },
    verdict: { read: "Worth reading", maybe: "Maybe", skip: "Skip" },
    saved: "Saved",
    savedMany: (n) => `Saved ${n} links`,
    alreadySaved: "Already saved",
    noLink: "I couldn't find a link in that message.",
    classifying: "classifying...",
    inTopic: (where) => `in ${where}`,
    action: "Action",
    missingText: "I couldn't read the text. Send a screenshot or open it on your computer.",
    suggestHead: (m) => (m ? `For ${m} min:` : "Read now:"),
    suggestNothingFits: (m) => `Nothing in your queue fits ${m} min.`,
    suggestEmpty: "Your reading queue is empty.",
    digestTitle: (date) => `Reading digest (${date})`,
    noDigest: "No weekly digest yet.",
    continues: (url) => `(continues${url ? `: ${url}` : " in the app"})`,
    topicUpdated: (name) => `Topic "${name}" updated`,
    curatorArchived: (n, days) => `Archived ${n} dated links older than ${days} days`,
    curatorDone: "Round finished.",
    curatorFewLinks: "Too few links to reorganize.",
    curatorNoKey: "No Claude API key: only basic maintenance ran.",
    curatorRefused: "The model declined the round.",
    curatorStopped: (why) => `Round stopped: ${why}.`,
    printReading: "Screenshot (reading the image...)",
    printUnreadable: "Screenshot (couldn't read the image)",
    printNoText: "Screenshot without readable text",
    printUntitled: "Untitled screenshot",
    fileReading: "File (reading...)",
    taskLabels: { why: "Why", what: "What will be done", steps: "Steps", expected: "What to expect", changes: "What changes", doneWhen: "Done when", background: "Background", item: "Item", saved: "Saved", note: "My note", triage: "First triage", takeaways: "Key points", project: "For", requested: "Requested", by: "Filed by", source: "Source", voler: "In Voler" },
    chatTitle: (name) => `WhatsApp chat: ${name.replace(/^(WhatsApp Chat with|WhatsApp Chat -|_chat)\s*/i, "") || "export"}`,
    exportTitle: (date, n) => `# Voler\n\nExported on ${date}. ${n} links.\n`,
    dateLocale: "en-US",
  },
  "pt-BR": {
    languageName: "português do Brasil",
    manifestDescription: "Salve links pelo Compartilhar e leia depois, organizados por assunto e avaliados contra os seus projetos.",
    other: "Outros",
    defaultCategories: ["IA", "Trabalho", "Negócios e Estratégia", "Tecnologia", "Economia e Finanças", "Política e Sociedade", "Saúde e Bem-estar", "Ciência", "Logística e Comércio Exterior", "Pessoal", "Outros"],
    draftProjectName: "Exemplo: meu produto",
    draftProjectDescription: "Descreva em duas linhas o que o projeto faz e o que você busca nele agora. A avaliação de cada leitura usa este texto.",
    reasonDatedOld: "datado e já com mais de uma semana",
    reasonDated: "datado, perde valor logo",
    reasonForProject: (priority, project) => `${priority} para ${project}`,
    reasonOldest: "na fila há mais tempo",
    priority: { high: "alta", medium: "média", low: "baixa" },
    verdict: { read: "Vale ler", maybe: "Talvez", skip: "Pode pular" },
    saved: "Salvo",
    savedMany: (n) => `Salvos ${n} links`,
    alreadySaved: "Já estava salvo",
    noLink: "Não encontrei link nessa mensagem.",
    classifying: "classificando...",
    inTopic: (where) => `em ${where}`,
    action: "Ação",
    missingText: "Não consegui ler o texto. Mande um print ou abra no computador.",
    suggestHead: (m) => (m ? `Para ${m} min:` : "Para ler agora:"),
    suggestNothingFits: (m) => `Nada na fila cabe em ${m} min.`,
    suggestEmpty: "A fila de leitura está vazia.",
    digestTitle: (date) => `Resumo de leituras (${date})`,
    noDigest: "Ainda não há resumo semanal.",
    continues: (url) => `(continua${url ? `: ${url}` : " no app"})`,
    topicUpdated: (name) => `Assunto "${name}" atualizado`,
    curatorArchived: (n, days) => `Arquivados ${n} links datados com mais de ${days} dias`,
    curatorDone: "Rodada concluída.",
    curatorFewLinks: "Poucos links para reorganizar.",
    curatorNoKey: "Sem chave do Claude: só a manutenção básica rodou.",
    curatorRefused: "O modelo recusou a rodada.",
    curatorStopped: (why) => `Rodada interrompida: ${why}.`,
    printReading: "Print (lendo a imagem...)",
    printUnreadable: "Print (não consegui ler a imagem)",
    printNoText: "Print sem texto legível",
    printUntitled: "Print sem título",
    fileReading: "Arquivo (lendo...)",
    taskLabels: { why: "Por quê", what: "O que será feito", steps: "Passos", expected: "O que esperar", changes: "O que muda", doneWhen: "Pronto quando", background: "Contexto", item: "Item", saved: "Salvo em", note: "Minha nota", triage: "Primeira triagem", takeaways: "Pontos principais", project: "Para", requested: "Pedido", by: "Criada por", source: "Fonte", voler: "No Voler" },
    chatTitle: (name) => `Conversa do WhatsApp: ${name.replace(/^(Conversa do WhatsApp com|WhatsApp Chat with|_chat)\s*/i, "") || "exportada"}`,
    exportTitle: (date, n) => `# Voler\n\nExportado em ${date}. ${n} links.\n`,
    dateLocale: "pt-BR",
  },
};

export const t = STRINGS[LANG];
export const strings = (lang) => STRINGS[lang] || STRINGS.en;

// The two lists of built-in topics are translations in the same order.
export function localCategory(name, lang = LANG) {
  const source = lang === "en" ? "pt-BR" : "en";
  const i = STRINGS[source].defaultCategories.indexOf(name);
  return i < 0 ? name : STRINGS[lang].defaultCategories[i];
}
