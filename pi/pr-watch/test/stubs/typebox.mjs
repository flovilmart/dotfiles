// Stand-in for the `typebox` package: the schema builders return plain objects.
export const Type = {
  Object: (properties) => ({ type: 'object', properties }),
  Optional: (schema) => ({ ...schema, optional: true }),
  String: (options = {}) => ({ type: 'string', ...options }),
}
