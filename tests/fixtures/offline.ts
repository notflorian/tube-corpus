// Providers must inject a synthetic transport or explicitly mock fetch.
globalThis.fetch = async () => { throw new Error('Unexpected network request in an offline test'); };
