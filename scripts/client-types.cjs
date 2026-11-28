module.exports = () => ({
  id: 'restmail-client-types',
  decorators: {
    oas3: {
      'unconstrained-recipient-json': () => ({
        Components: {
          leave({ schemas }) {
            const schema = schemas?.NulFreeJSON;
            if (schema) {
              // openapi-typescript emits circular indexed accesses for this schema.
              // Use unknown in the TypeScript clients and retain validation in OpenAPI.
              schemas.NulFreeJSON = { description: schema.description };
            }
          },
        },
      }),
    },
  },
});
