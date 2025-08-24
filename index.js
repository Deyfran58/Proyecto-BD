// index.js
const { ApolloServer, gql } = require('apollo-server');
const { MongoClient, ObjectId } = require('mongodb');
require('dotenv').config({ path: './conexion.env' });

const MONGODB_URI = process.env.MONGODB_URI || 'mongodb://localhost:27017/Proyecto';
const PORT = process.env.PORT || 4000;

let db;

// ---------- Conexión a Mongo + índices ----------
async function startDb() {
  const client = new MongoClient(MONGODB_URI, { ignoreUndefined: true });
  await client.connect();

  const dbNameFromUri = (() => {
    try {
      const afterSlash = MONGODB_URI.split('/').pop();
      const name = afterSlash?.split('?')[0];
      return name && !name.includes(':') ? name : null;
    } catch { return null; }
  })();
  db = client.db(dbNameFromUri || 'Proyecto');

  // Índices
  await Promise.all([
    db.collection('professionals').createIndex({ services: 1 }),
    db.collection('vacancies').createIndex({ serviceId: 1, createdAt: -1 }),
    db.collection('applications').createIndex({ professionalId: 1, appliedAt: 1 }),
    db.collection('applications').createIndex(
      { professionalId: 1, vacancyId: 1 },
      { unique: true, name: 'uq_application' }
    ),
  ]);

  console.log('✅ MongoDB connected');
  return db;
}

// ---------- Esquema GraphQL ----------
const typeDefs = gql`
  type Service { id: ID!, name: String! }

  type Vacante {
    id: ID!
    titulo: String!
    area: Service!
    empleador: String!
    ubicacion: String
    fecha: String!
  }

  type Oferente {
    id: ID!
    nombre: String
    apellido: String
    correo_electronico: String
    genero: String
    servicios: [Service!]!
  }

  type EmpleadorResumen {
    id: ID!
    nombre: String!
    cedula: String
    puestosOfertados: Int!
  }

  type AreaStat { area: String!, cantidad: Int!, porcentaje: Float! }
  type GeneroStat { genero: String!, cantidad: Int! }

  type Query {
    resumenEmpleador(id: ID!): EmpleadorResumen
    obtenerOferentes: [Oferente!]!
    inventarioVacantes: [Vacante!]!
    postulantesPorArea(serviceId: ID!): [String!]!
    profesionalesPorAreaStats: [AreaStat!]!
    profesionalesPorGenero: [GeneroStat!]!
  }

  type Mutation {
    aplicar(professionalId: ID!, vacancyId: ID!): Boolean!
  }
`;

// ---------- Resolvers ----------
const resolvers = {
  Query: {
    async resumenEmpleador(_, { id }) {
      const _id = new ObjectId(id);
      const emp = await db.collection('employers').findOne({ _id });
      if (!emp) return null;

      const puestosOfertados = await db.collection('vacancies').countDocuments({ employerId: _id });
      const nombrePersona = [emp.firstName, emp.lastName].filter(Boolean).join(' ') || null;
      const nombreEmpresa = emp.companyName || null;
      const nombre = nombreEmpresa ?? nombrePersona;

      return {
        id: String(emp._id),
        nombre,
        cedula: emp.taxId ?? null,
        puestosOfertados
      };
    },

    async obtenerOferentes() {
      const pros = await db.collection('professionals').find().toArray();
      const allServiceIds = [...new Set(pros.flatMap(p => p.services || []))];
      const services = await db.collection('services')
        .find({ _id: { $in: allServiceIds } }).toArray();
      const map = new Map(services.map(s => [String(s._id), s]));

      return pros.map(p => ({
        id: String(p._id),
        nombre: p.firstName ?? null,
        apellido: p.lastName ?? null,
        correo_electronico: p.email ?? null,
        genero: p.gender ?? null,
        servicios: (p.services || [])
          .map(sid => map.get(String(sid)))
          .filter(Boolean)
          .map(s => ({ id: String(s._id), name: s.name }))
      }));
    },

    async inventarioVacantes() {
      const rows = await db.collection('vacancies').aggregate([
        { $lookup: { from: 'services', localField: 'serviceId', foreignField: '_id', as: 'area' } },
        { $lookup: { from: 'employers', localField: 'employerId', foreignField: '_id', as: 'emp' } },
        { $set: { area: { $first: '$area' }, emp: { $first: '$emp' } } },
        { $sort: { createdAt: -1 } }
      ]).toArray();

      return rows.map(v => ({
        id: String(v._id),
        titulo: v.title,
        area: { id: String(v.area._id), name: v.area.name },
        empleador: v.emp?.companyName
          ?? [v.emp?.firstName, v.emp?.lastName].filter(Boolean).join(' '),
        ubicacion: v.location ?? null,
        fecha: new Date(v.createdAt).toISOString()
      }));
    },

    async postulantesPorArea(_, { serviceId }) {
      const sId = new ObjectId(serviceId);
      const agg = await db.collection('applications').aggregate([
        { $lookup: { from: 'vacancies', localField: 'vacancyId', foreignField: '_id', as: 'vac' } },
        { $unwind: '$vac' },
        { $match: { 'vac.serviceId': sId } },
        { $lookup: { from: 'professionals', localField: 'professionalId', foreignField: '_id', as: 'pro' } },
        { $unwind: '$pro' },
        { $project: {
            nombre: { $trim: { input: {
              $concat: [ { $ifNull:['$pro.firstName',''] }, ' ', { $ifNull:['$pro.lastName',''] } ]
            } } }
        }},
        { $group: { _id: null, nombres: { $addToSet: '$nombre' } } }
      ]).toArray();

      return (agg[0]?.nombres || []).filter(n => n && n.trim().length > 0);
    },

    async profesionalesPorAreaStats() {
      const agg = await db.collection('professionals').aggregate([
        { $unwind: '$services' },
        { $lookup: { from: 'services', localField: 'services', foreignField: '_id', as: 's' } },
        { $unwind: '$s' },
        { $group: { _id: '$s.name', cantidad: { $sum: 1 } } },
        { $sort: { cantidad: -1 } }
      ]).toArray();

      const total = agg.reduce((a, c) => a + c.cantidad, 0) || 1;
      return agg.map(x => ({
        area: x._id,
        cantidad: x.cantidad,
        porcentaje: Math.round((x.cantidad / total) * 10000) / 100
      }));
    },

    async profesionalesPorGenero() {
      const agg = await db.collection('professionals').aggregate([
        { $group: { _id: '$gender', cantidad: { $sum: 1 } } }
      ]).toArray();

      return agg.map(x => ({ genero: x._id ?? 'N/D', cantidad: x.cantidad }));
    }
  },

  Mutation: {
    async aplicar(_, { professionalId, vacancyId }) {
      const pId = new ObjectId(professionalId);
      const vId = new ObjectId(vacancyId);

      // Validar existencia
      const [p, v] = await Promise.all([
        db.collection('professionals').findOne({ _id: pId }),
        db.collection('vacancies').findOne({ _id: vId })
      ]);
      if (!p) throw new Error('Professional not found');
      if (!v) throw new Error('Vacancy not found');

      // Regla 3 por mes (UTC)
      const now = new Date();
      const y = now.getUTCFullYear(), m = now.getUTCMonth();
      const start = new Date(Date.UTC(y, m, 1));
      const end = new Date(Date.UTC(y, m + 1, 1));

      const cnt = await db.collection('applications').countDocuments({
        professionalId: pId,
        appliedAt: { $gte: start, $lt: end }
      });
      if (cnt >= 3) throw new Error('Monthly application limit (3) reached.');

      // Insertar con control de duplicados
      try {
        await db.collection('applications').insertOne({
          professionalId: pId,
          vacancyId: vId,
          appliedAt: now,
          status: 'POSTULADO'
        });
        return true;
      } catch (e) {
        if (e.code === 11000) throw new Error('Already applied to this vacancy.');
        throw e;
      }
    }
  }
};

// ---------- Arranque ----------
(async () => {
  await startDb();
  const server = new ApolloServer({ typeDefs, resolvers });
  const { url } = await server.listen({ port: PORT });
  console.log(`🚀 GraphQL listo en ${url}`);
})();
