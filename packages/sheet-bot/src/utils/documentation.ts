export const makeSheetWebDocumentationUrl = (sheetWebBaseUrl: URL, path: string) => {
  const baseUrl = new URL(sheetWebBaseUrl);
  if (!baseUrl.pathname.endsWith("/")) {
    baseUrl.pathname += "/";
  }

  return new URL(path, baseUrl).href;
};

export const commandMigrationUrl = (base: URL) =>
  makeSheetWebDocumentationUrl(base, "docs/tiarabot/command-reference#command-migration");
