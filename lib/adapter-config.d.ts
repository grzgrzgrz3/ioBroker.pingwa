// Types of `this.config`: keep them in sync with `native` in io-package.json

declare global {
    namespace ioBroker {
        interface AdapterConfig {
            /** The pingwa key; js-controller decrypts it */
            apiKey: string;
            /** Who gets a message without a recipient: me, team, an id or a name */
            defaultRecipient: string;
            /** The menu buttons in WhatsApp */
            buttons: {
                label: string;
                state: string;
                value: string;
                reply: string;
                confirm: boolean;
                script: boolean;
            }[];
        }
    }
}

// this is required so the above AdapterConfig is found by TypeScript / type checking
export {};
