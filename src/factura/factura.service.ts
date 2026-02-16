import { Injectable, Logger, NotFoundException, BadRequestException, InternalServerErrorException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { EstadoFactura, Prisma } from '@prisma/client';
import { CrearFacturaDto, FacturaDto } from './dto/factura.dto';

@Injectable()
export class FacturaService {
  private readonly logger = new Logger(FacturaService.name);

  constructor(private readonly prisma: PrismaService) { }

  // ==================== MÉTODOS EXISTENTES ====================

  async procesarFacturas(data: CrearFacturaDto) {
    try {
      this.logger.log(`Procesando ${data.facturas?.length || 0} facturas`);

      if (!data.facturas || data.facturas.length === 0) {
        throw new BadRequestException('No se enviaron facturas para procesar');
      }

      const resultados = [];

      for (const facturaDto of data.facturas) {
        try {
          const res = await this.guardarFactura(facturaDto);
          resultados.push(res);
        } catch (error: any) {
          this.logger.error(`Error procesando factura ${facturaDto.serie}-${facturaDto.numero}: ${error.message}`);
          resultados.push({
            success: false,
            error: error.message,
            serie: facturaDto.serie,
            numero: facturaDto.numero,
            mensaje: 'Error al procesar factura'
          });
        }
      }

      const exitosos = resultados.filter(r => r.success).length;
      const fallidos = resultados.filter(r => !r.success).length;

      this.logger.log(`Procesamiento completado: ${exitosos} exitosos, ${fallidos} fallidos`);

      return {
        total: resultados.length,
        exitosos,
        fallidos,
        resultados
      };

    } catch (error) {
      this.logger.error(`Error en procesarFacturas: ${error.message}`, error.stack);
      throw new InternalServerErrorException(
        `Error al procesar facturas: ${error.message}`
      );
    }
  }

  async guardarFactura(f: FacturaDto, archivos?: { xml: string; pdf: string; cdr: string; }) {
    try {
      this.logger.log(`Guardando factura ${f.serie}-${f.numero}`);

      // Validar datos requeridos
      if (!f.rucEmisor || !f.serie || !f.numero || !f.fechaEmision) {
        throw new BadRequestException('Faltan datos requeridos para guardar la factura');
      }

      if (!/^\d{11}$/.test(f.rucEmisor)) {
        throw new BadRequestException('RUC del emisor debe tener 11 dígitos');
      }

      // Upsert proveedor
      await this.prisma.proveedor.upsert({
        where: { rucProveedor: f.rucEmisor },
        update: { razonSocial: this.sanitizeString(f.razonSocial || '') },
        create: {
          rucProveedor: f.rucEmisor,
          razonSocial: this.sanitizeString(f.razonSocial || f.rucEmisor)
        },
      });

      const numeroNormalizado = this.normalizarNumero(f.numero);
      const numeroComprobante = `${f.serie.toUpperCase()}-${numeroNormalizado}`;

      const existente = await this.prisma.factura.findUnique({
        where: { numeroComprobante },
      });

      let facturaId: number;

      if (existente) {
        facturaId = existente.idFactura;
        
        // Parsear fecha
        let fechaEmision: Date;
        try {
          const [day, month, year] = f.fechaEmision.split('/').map(Number);
          fechaEmision = new Date(year, month - 1, day);
          if (isNaN(fechaEmision.getTime())) {
            throw new Error('Fecha inválida');
          }
        } catch (dateError) {
          fechaEmision = new Date();
          this.logger.warn(`Fecha inválida ${f.fechaEmision}, usando fecha actual`);
        }

        let nuevoEstado = existente.estado;

        if (existente.estado !== EstadoFactura.CONTABILIZADO) {
          nuevoEstado = EstadoFactura.REGISTRADO;
        }

        await this.prisma.factura.update({
          where: { numeroComprobante },
          data: {
            fechaEmision,
            moneda: f.moneda || 'PEN',
            costoTotal: new Prisma.Decimal(Number(f.costoTotal) || 0),
            igv: new Prisma.Decimal(Number(f.igv) || 0),
            importeTotal: new Prisma.Decimal(Number(f.importeTotal) || 0),
            estado: nuevoEstado,
          },
        });

        if (f.productos && f.productos.length > 0) {
          await this.prisma.detalleFactura.deleteMany({
            where: { facturaId: existente.idFactura },
          });

          await this.prisma.detalleFactura.createMany({
            data: f.productos.map(p => ({
              facturaId: existente.idFactura,
              descripcion: this.sanitizeString(p.descripcion || ''),
              cantidad: new Prisma.Decimal(Number(p.cantidad) || 0),
              costoUnitario: new Prisma.Decimal(Number(p.costoUnitario) || 0),
              unidadMedida: this.sanitizeString(p.unidadMedida || 'UNIDAD'),
            })),
          });
        }

        this.logger.log(`Factura ${numeroComprobante} actualizada y marcada como ${nuevoEstado}`);
      } else {
        // SI NO EXISTE: Crear nueva como CONSULTADO
        let fechaEmision: Date;
        try {
          const [day, month, year] = f.fechaEmision.split('/').map(Number);
          fechaEmision = new Date(year, month - 1, day);
          if (isNaN(fechaEmision.getTime())) {
            throw new Error('Fecha inválida');
          }
        } catch (dateError) {
          fechaEmision = new Date();
          this.logger.warn(`Fecha inválida ${f.fechaEmision}, usando fecha actual`);
        }

        const nuevaFactura = await this.prisma.factura.create({
          data: {
            numeroComprobante,
            serie: f.serie.toUpperCase(),
            numero: numeroNormalizado,
            fechaEmision,
            moneda: f.moneda || 'PEN',
            costoTotal: new Prisma.Decimal(Number(f.costoTotal) || 0),
            igv: new Prisma.Decimal(Number(f.igv) || 0),
            importeTotal: new Prisma.Decimal(Number(f.importeTotal) || 0),
            estado: EstadoFactura.CONSULTADO,
            usuarioId: 1,
            proveedorRuc: f.rucEmisor,
            detalles: f.productos && f.productos.length > 0 ? {
              create: f.productos.map(p => ({
                descripcion: this.sanitizeString(p.descripcion || ''),
                cantidad: new Prisma.Decimal(Number(p.cantidad) || 0),
                costoUnitario: new Prisma.Decimal(Number(p.costoUnitario) || 0),
                unidadMedida: this.sanitizeString(p.unidadMedida || 'UNIDAD'),
              })),
            } : undefined,
          },
        });
        facturaId = nuevaFactura.idFactura;
        this.logger.log(`Factura ${numeroComprobante} creada con ID ${facturaId}`);
      }

      // Guardar archivos en comprobante electrónico
      if (archivos && (archivos.xml || archivos.pdf || archivos.cdr)) {
        this.logger.log(`Guardando archivos para factura ${numeroComprobante}...`);
        
        try {
          await this.prisma.comprobanteElectronico.upsert({
            where: { facturaId: facturaId },
            update: {
              xml: archivos.xml || undefined,
              pdf: archivos.pdf || undefined,
              cdr: archivos.cdr || undefined,
              fechaRecepcion: new Date(),
              estadoSunat: 'RECIBIDO'
            },
            create: {
              facturaId: facturaId,
              xml: archivos.xml || '',
              pdf: archivos.pdf || '',
              cdr: archivos.cdr || '',
              fechaRecepcion: new Date(),
              estadoSunat: 'RECIBIDO'
            }
          });
          this.logger.log(`Archivos guardados exitosamente.`);
        } catch (archivosError) {
          this.logger.error(`Error guardando archivos: ${archivosError.message}`);
          // No fallar la operación principal por error en archivos
        }
      }

      return {
        success: true,
        message: existente ? 'Factura actualizada y registrada' : 'Factura creada',
        id: facturaId,
        numeroComprobante,
        actualizada: !!existente,
        creada: !existente
      };

    } catch (error) {
      this.logger.error(`Error en guardarFactura para ${f.serie}-${f.numero}: ${error.message}`, error.stack);
      
      if (error instanceof BadRequestException) {
        throw error;
      }
      
      throw new InternalServerErrorException(
        `Error al guardar factura: ${error.message}`
      );
    }
  }

  async crearDesdeOCR(datos: {
    ruc?: string;
    numero?: string;
    fecha?: string;
    monto?: string;
    usuarioId?: number
  }) {
    try {
      this.logger.log('Crear factura desde OCR', {
        ruc: datos.ruc,
        numero: datos.numero
      });

      if (!datos.ruc) {
        throw new BadRequestException('RUC no detectado en la imagen');
      }

      if (!datos.numero) {
        throw new BadRequestException('Número de comprobante no detectado en la imagen');
      }

      if (!/^\d{11}$/.test(datos.ruc)) {
        throw new BadRequestException('RUC debe tener 11 dígitos');
      }

      await this.prisma.proveedor.upsert({
        where: { rucProveedor: datos.ruc },
        update: {},
        create: {
          rucProveedor: datos.ruc,
          razonSocial: 'Proveedor desde OCR'
        },
      });

      let serie = 'F001';
      let numero = datos.numero;
      
      if (datos.numero.includes('-')) {
        const parts = datos.numero.split('-');
        serie = parts[0].toUpperCase();
        numero = parts[1];
      } else if (/^[A-Za-z]{1,4}\d+$/.test(datos.numero)) {
        // Formato como F001123456
        const match = datos.numero.match(/^([A-Za-z]{1,4})(\d+)$/);
        if (match) {
          serie = match[1].toUpperCase();
          numero = match[2];
        }
      }
      
      const numeroNormalizado = this.normalizarNumero(numero);
      const numeroComprobanteFinal = `${serie}-${numeroNormalizado}`;

      const existente = await this.prisma.factura.findUnique({
        where: { numeroComprobante: numeroComprobanteFinal }
      });

      if (existente) {
        this.logger.warn('Factura ya registrada', {
          id: existente.idFactura,
          numero: datos.numero
        });
        return {
          created: false,
          factura: existente,
          mensaje: 'La factura ya existe en el sistema'
        };
      }

      let fechaEmision: Date;
      try {
        if (datos.fecha) {
          fechaEmision = new Date(datos.fecha);
          if (isNaN(fechaEmision.getTime())) {
            fechaEmision = new Date();
          }
        } else {
          fechaEmision = new Date();
        }
      } catch {
        fechaEmision = new Date();
      }

      const total = datos.monto ? Number(datos.monto.replace(/[^0-9.-]/g, '')) : 0;
      const igv = total * 0.18;
      const costoTotal = total - igv;

      const created = await this.prisma.factura.create({
        data: {
          numeroComprobante: numeroComprobanteFinal,
          serie,
          numero: numeroNormalizado,
          fechaEmision,
          importeTotal: new Prisma.Decimal(total),
          costoTotal: new Prisma.Decimal(costoTotal),
          igv: new Prisma.Decimal(igv),
          moneda: 'PEN',
          estado: EstadoFactura.CONSULTADO,
          usuarioId: datos.usuarioId ?? 1,
          proveedorRuc: datos.ruc,
        },
      });

      this.logger.log('Factura creada desde OCR', {
        id: created.idFactura,
        numero: created.numeroComprobante
      });

      return {
        created: true,
        factura: created,
        mensaje: 'Factura creada correctamente'
      };

    } catch (error) {
      this.logger.error(`Error en crearDesdeOCR: ${error.message}`, error.stack);
      
      if (error instanceof BadRequestException) {
        throw error;
      }
      
      throw new InternalServerErrorException(
        `Error al crear factura desde OCR: ${error.message}`
      );
    }
  }

  async buscarPorNumero(numeroComprobante: string) {
    try {
      this.logger.log(`Buscando factura por número: ${numeroComprobante}`);

      if (!numeroComprobante) {
        throw new BadRequestException('Número de comprobante requerido');
      }

      let numeroCompNormalizado = numeroComprobante;
      if (numeroComprobante.includes('-')) {
        const [s, n] = numeroComprobante.split('-');
        numeroCompNormalizado = `${s.toUpperCase()}-${this.normalizarNumero(n)}`;
      }

      const factura = await this.prisma.factura.findUnique({
        where: { numeroComprobante: numeroCompNormalizado },
        include: {
          detalles: true,
          proveedor: true,
          comprobanteElectronico: true,
        },
      });

      if (!factura) {
        return null;
      }

      let estadoFinal = factura.estado;

      if (factura.estado === EstadoFactura.CONTABILIZADO) {
        estadoFinal = EstadoFactura.CONTABILIZADO;
      } else if (factura.estado === EstadoFactura.REGISTRADO) {
        estadoFinal = EstadoFactura.REGISTRADO;
      } else if (factura.estado === EstadoFactura.CON_DETALLE) {
        estadoFinal = EstadoFactura.CON_DETALLE;
      }

      return {
        ...factura,
        estadoFinal,
      };

    } catch (error) {
      this.logger.error(`Error en buscarPorNumero: ${error.message}`, error.stack);
      throw new InternalServerErrorException(
        `Error al buscar factura: ${error.message}`
      );
    }
  }

  async guardarProductosFactura(numeroComprobante: string, productos: any[]) {
    try {
      this.logger.log(`Guardando productos para factura: ${numeroComprobante}`);

      if (!numeroComprobante) {
        throw new BadRequestException('Número de comprobante requerido');
      }

      if (!productos || productos.length === 0) {
        throw new BadRequestException('Se requiere al menos un producto');
      }

      const factura = await this.prisma.factura.findUnique({
        where: { numeroComprobante },
      });

      if (!factura) {
        throw new NotFoundException(`Factura ${numeroComprobante} no encontrada`);
      }

      // Validar productos
      for (let i = 0; i < productos.length; i++) {
        const p = productos[i];
        if (!p.descripcion) {
          throw new BadRequestException(`Producto ${i + 1}: descripción requerida`);
        }
        if (p.cantidad !== undefined && isNaN(Number(p.cantidad))) {
          throw new BadRequestException(`Producto ${i + 1}: cantidad inválida`);
        }
      }

      await this.prisma.detalleFactura.deleteMany({
        where: { facturaId: factura.idFactura },
      });

      this.logger.log(`Productos anteriores eliminados para factura ID: ${factura.idFactura}`);

      const productosCreados = await this.prisma.detalleFactura.createMany({
        data: productos.map(p => ({
          facturaId: factura.idFactura,
          descripcion: this.sanitizeString(p.descripcion || ''),
          cantidad: new Prisma.Decimal(Number(p.cantidad) || 0),
          costoUnitario: new Prisma.Decimal(Number(p.costoUnitario) || 0),
          unidadMedida: this.sanitizeString(p.unidadMedida || 'UNIDAD'),
        })),
        skipDuplicates: false,
      });

      let estadoActualizado = false;
      if (factura.estado === EstadoFactura.CONSULTADO) {
        await this.prisma.factura.update({
          where: { numeroComprobante },
          data: { estado: EstadoFactura.CON_DETALLE },
        });
        estadoActualizado = true;
        this.logger.log(`Estado actualizado a CON_DETALLE`);
      }

      return {
        success: true,
        productosGuardados: productosCreados.count,
        facturaId: factura.idFactura,
        estadoActualizado,
      };

    } catch (error) {
      this.logger.error(`Error en guardarProductosFactura: ${error.message}`, error.stack);
      
      if (error instanceof BadRequestException || error instanceof NotFoundException) {
        throw error;
      }
      
      throw new InternalServerErrorException(
        `Error guardando productos: ${error.message}`
      );
    }
  }

  async scrapingCompletado(numeroComprobante: string, productos?: any[]) {
    try {
      this.logger.log(`Scraping completado para: ${numeroComprobante}`);

      if (!numeroComprobante) {
        throw new BadRequestException('Número de comprobante requerido');
      }

      let numeroCompNormalizado = numeroComprobante;
      if (numeroComprobante.includes('-')) {
        const [s, n] = numeroComprobante.split('-');
        numeroCompNormalizado = `${s.toUpperCase()}-${this.normalizarNumero(n)}`;
      }

      const factura = await this.prisma.factura.findUnique({
        where: { numeroComprobante: numeroCompNormalizado },
        include: { detalles: true },
      });

      if (!factura) {
        throw new NotFoundException(`Factura ${numeroComprobante} no encontrada`);
      }

      let productosGuardados = 0;
      if (productos && productos.length > 0) {
        try {
          const resultado = await this.guardarProductosFactura(numeroComprobante, productos);
          productosGuardados = resultado.productosGuardados;
        } catch (productosError) {
          this.logger.error(`Error guardando productos: ${productosError.message}`);
          // Continuar con el proceso aunque falle guardar productos
        }
      }

      let estadoFinal: EstadoFactura;

      if (factura.estado === EstadoFactura.REGISTRADO ||
        factura.estado === EstadoFactura.CONTABILIZADO) {
        estadoFinal = factura.estado;
      } else {
        estadoFinal = EstadoFactura.CON_DETALLE;
      }

      const actualizada = await this.prisma.factura.update({
        where: { numeroComprobante: numeroCompNormalizado },
        data: { estado: estadoFinal },
        include: { detalles: true, proveedor: true },
      });

      this.logger.log(`Factura marcada como ${estadoFinal}`);

      return {
        success: true,
        factura: actualizada,
        productosGuardados,
        mensaje: estadoFinal === EstadoFactura.CON_DETALLE
          ? 'Estado CON_DETALLE persistido'
          : `Factura mantiene estado ${estadoFinal}`,
      };

    } catch (error) {
      this.logger.error(`Error en scrapingCompletado: ${error.message}`, error.stack);
      
      return {
        success: false,
        error: error.message,
        mensaje: 'Error al procesar scraping completado'
      };
    }
  }

  async obtenerFacturaParaUI(numeroComprobante: string) {
    try {
      this.logger.log(`Obteniendo factura para UI: ${numeroComprobante}`);

      if (!numeroComprobante) {
        throw new BadRequestException('Número de comprobante requerido');
      }

      let numeroCompNormalizado = numeroComprobante;
      if (numeroComprobante.includes('-')) {
        const [s, n] = numeroComprobante.split('-');
        numeroCompNormalizado = `${s.toUpperCase()}-${this.normalizarNumero(n)}`;
      }

      const factura = await this.prisma.factura.findUnique({
        where: { numeroComprobante: numeroCompNormalizado },
        include: {
          detalles: true,
          proveedor: true,
          comprobanteElectronico: true,
        },
      });

      if (!factura) {
        throw new NotFoundException(`Factura ${numeroComprobante} no encontrada`);
      }

      let estadoFinal = factura.estado;

      if (factura.estado === EstadoFactura.CONTABILIZADO) {
        estadoFinal = EstadoFactura.CONTABILIZADO;
      } else if (factura.estado === EstadoFactura.REGISTRADO) {
        estadoFinal = EstadoFactura.REGISTRADO;
      } else if (factura.estado === EstadoFactura.CON_DETALLE) {
        estadoFinal = EstadoFactura.CON_DETALLE;
      }

      const estadoUI = this.formatearEstadoParaUI(factura.estado);
      const estadoFinalUI = this.formatearEstadoParaUI(estadoFinal);

      return {
        ...factura,
        estado: estadoUI,
        estadoFinal: estadoFinalUI,
        _estadoOriginal: factura.estado,
      };

    } catch (error) {
      this.logger.error(`Error en obtenerFacturaParaUI: ${error.message}`, error.stack);
      
      if (error instanceof BadRequestException || error instanceof NotFoundException) {
        throw error;
      }
      
      throw new InternalServerErrorException(
        `Error al obtener factura: ${error.message}`
      );
    }
  }

  async obtenerFacturasParaUI(usuarioId: number = 1) {
    try {
      this.logger.log(`Obteniendo facturas para UI - Usuario: ${usuarioId}`);

      const facturas = await this.prisma.factura.findMany({
        where: { usuarioId },
        include: {
          detalles: true,
          proveedor: true,
        },
        orderBy: { fechaEmision: 'desc' },
      });

      const facturasFormateadas = facturas.map(factura => {
        let estadoFinal = factura.estado;

        if (factura.estado === EstadoFactura.CONTABILIZADO) {
          estadoFinal = EstadoFactura.CONTABILIZADO;
        } else if (factura.estado === EstadoFactura.REGISTRADO) {
          estadoFinal = EstadoFactura.REGISTRADO;
        } else if (factura.estado === EstadoFactura.CON_DETALLE) {
          estadoFinal = EstadoFactura.CON_DETALLE;
        }

        return {
          ...factura,
          estado: this.formatearEstadoParaUI(factura.estado),
          estadoFinal: this.formatearEstadoParaUI(estadoFinal),
        };
      });

      return facturasFormateadas;

    } catch (error) {
      this.logger.error(`Error en obtenerFacturasParaUI: ${error.message}`, error.stack);
      throw new InternalServerErrorException(
        `Error al obtener facturas: ${error.message}`
      );
    }
  }

  async marcarConDetalle(numeroComprobante: string) {
    try {
      this.logger.log(`Marcando con detalle: ${numeroComprobante}`);

      if (!numeroComprobante) {
        throw new BadRequestException('Número de comprobante requerido');
      }

      let numeroCompNormalizado = numeroComprobante;
      if (numeroComprobante.includes('-')) {
        const [s, n] = numeroComprobante.split('-');
        numeroCompNormalizado = `${s.toUpperCase()}-${this.normalizarNumero(n)}`;
      }

      const facturaExistente = await this.prisma.factura.findUnique({
        where: { numeroComprobante: numeroCompNormalizado },
      });

      if (!facturaExistente) {
        throw new NotFoundException(`Factura ${numeroComprobante} no encontrada`);
      }

      if (facturaExistente.estado === EstadoFactura.REGISTRADO ||
        facturaExistente.estado === EstadoFactura.CONTABILIZADO) {
        this.logger.warn(`Factura ya está ${facturaExistente.estado}, no se cambia`);
        return facturaExistente;
      }

      const factura = await this.prisma.factura.update({
        where: { numeroComprobante: numeroCompNormalizado },
        data: { estado: EstadoFactura.CON_DETALLE },
        include: { detalles: true, proveedor: true },
      });

      this.logger.log(`Estado actualizado a CON_DETALLE`);
      return factura;

    } catch (error) {
      this.logger.error(`Error en marcarConDetalle: ${error.message}`, error.stack);
      
      if (error instanceof BadRequestException || error instanceof NotFoundException) {
        throw error;
      }
      
      throw new InternalServerErrorException(
        `Error marcando factura con detalle: ${error.message}`
      );
    }
  }

  async registrarFactura(numeroComprobante: string) {
    try {
      this.logger.log(`Registrando factura: ${numeroComprobante}`);

      if (!numeroComprobante) {
        throw new BadRequestException('Número de comprobante requerido');
      }

      let numeroCompNormalizado = numeroComprobante;
      if (numeroComprobante.includes('-')) {
        const [s, n] = numeroComprobante.split('-');
        numeroCompNormalizado = `${s.toUpperCase()}-${this.normalizarNumero(n)}`;
      }

      const factura = await this.prisma.factura.update({
        where: { numeroComprobante: numeroCompNormalizado },
        data: { estado: EstadoFactura.REGISTRADO },
      });

      this.logger.log(`Estado actualizado a REGISTRADO`);
      return factura;

    } catch (error) {
      this.logger.error(`Error en registrarFactura: ${error.message}`, error.stack);
      
      if (error.code === 'P2025') {
        throw new NotFoundException(`Factura ${numeroComprobante} no encontrada`);
      }
      
      throw new InternalServerErrorException(
        `Error registrando factura: ${error.message}`
      );
    }
  }

  async obtenerFacturasPorUsuario(usuarioId: number = 1) {
    try {
      this.logger.log(`Obteniendo facturas para usuario: ${usuarioId}`);

      const facturas = await this.prisma.factura.findMany({
        where: { usuarioId },
        include: {
          detalles: true,
          proveedor: true,
          comprobanteElectronico: true,
        },
        orderBy: { fechaEmision: 'desc' },
      });

      const facturasConEstado = facturas.map(factura => {
        let estadoFinal = factura.estado;

        if (factura.estado === EstadoFactura.CONTABILIZADO) {
          estadoFinal = EstadoFactura.CONTABILIZADO;
        } else if (factura.estado === EstadoFactura.REGISTRADO) {
          estadoFinal = EstadoFactura.REGISTRADO;
        } else if (factura.estado === EstadoFactura.CON_DETALLE) {
          estadoFinal = EstadoFactura.CON_DETALLE;
        }

        return {
          ...factura,
          estadoFinal,
        };
      });

      return facturasConEstado;

    } catch (error) {
      this.logger.error(`Error en obtenerFacturasPorUsuario: ${error.message}`, error.stack);
      throw new InternalServerErrorException(
        `Error al obtener facturas: ${error.message}`
      );
    }
  }

  async actualizarEstadoFactura(numeroComprobante: string, nuevoEstado: EstadoFactura) {
    try {
      this.logger.log(`Actualizando estado de factura ${numeroComprobante} a ${nuevoEstado}`);

      if (!numeroComprobante) {
        throw new BadRequestException('Número de comprobante requerido');
      }

      if (!Object.values(EstadoFactura).includes(nuevoEstado)) {
        throw new BadRequestException(`Estado inválido: ${nuevoEstado}`);
      }

      let numeroCompNormalizado = numeroComprobante;
      if (numeroComprobante.includes('-')) {
        const [s, n] = numeroComprobante.split('-');
        numeroCompNormalizado = `${s.toUpperCase()}-${this.normalizarNumero(n)}`;
      }

      const factura = await this.prisma.factura.update({
        where: { numeroComprobante: numeroCompNormalizado },
        data: {
          estado: nuevoEstado,
        },
      });

      this.logger.log(`Estado actualizado exitosamente a ${nuevoEstado}`);
      return factura;

    } catch (error) {
      this.logger.error(`Error actualizando estado: ${error.message}`, error.stack);
      
      if (error.code === 'P2025') {
        throw new NotFoundException(`Factura ${numeroComprobante} no encontrada`);
      }
      
      if (error instanceof BadRequestException) {
        throw error;
      }
      
      throw new InternalServerErrorException(
        `Error actualizando estado: ${error.message}`
      );
    }
  }

  async registrarDesdeSunat(datos: any) {
    try {
      this.logger.log('Registrando factura desde SUNAT');

      if (!datos.rucEmisor || !datos.serie || !datos.numero) {
        throw new BadRequestException('Datos incompletos para registrar factura desde SUNAT');
      }

      const numeroNormalizado = this.normalizarNumero(datos.numero);
      const numeroComprobante = `${datos.serie.toUpperCase()}-${numeroNormalizado}`;

      const existente = await this.prisma.factura.findUnique({
        where: { numeroComprobante },
      });

      if (existente) {
        this.logger.log(`Factura ${numeroComprobante} ya existe en BD`);
        return existente;
      }

      await this.prisma.proveedor.upsert({
        where: { rucProveedor: datos.rucEmisor },
        update: { razonSocial: this.sanitizeString(datos.razonSocial || datos.rucEmisor) },
        create: {
          rucProveedor: datos.rucEmisor,
          razonSocial: this.sanitizeString(datos.razonSocial || datos.rucEmisor),
        },
      });

      let fechaEmision: Date;
      try {
        if (datos.fechaEmision) {
          if (datos.fechaEmision.includes('/')) {
            const [day, month, year] = datos.fechaEmision.split('/').map(Number);
            fechaEmision = new Date(year, month - 1, day);
          } else {
            fechaEmision = new Date(datos.fechaEmision);
          }
          if (isNaN(fechaEmision.getTime())) {
            fechaEmision = new Date();
          }
        } else {
          fechaEmision = new Date();
        }
      } catch {
        fechaEmision = new Date();
      }

      const factura = await this.prisma.factura.create({
        data: {
          numeroComprobante,
          serie: datos.serie.toUpperCase(),
          numero: numeroNormalizado,
          fechaEmision,
          moneda: datos.moneda || 'PEN',
          costoTotal: new Prisma.Decimal(Number(datos.costoTotal) || 0),
          igv: new Prisma.Decimal(Number(datos.igv) || 0),
          importeTotal: new Prisma.Decimal(Number(datos.importeTotal) || 0),
          estado: EstadoFactura.CONSULTADO,
          usuarioId: datos.usuarioId || 1,
          proveedorRuc: datos.rucEmisor,
        },
      });

      this.logger.log(`Factura ${numeroComprobante} registrada en BD con ID: ${factura.idFactura}`);
      return factura;

    } catch (error) {
      this.logger.error(`Error en registrarDesdeSunat: ${error.message}`, error.stack);
      
      if (error instanceof BadRequestException) {
        throw error;
      }
      
      throw new InternalServerErrorException(
        `Error registrando factura desde SUNAT: ${error.message}`
      );
    }
  }

  async obtenerArchivoComprobante(numeroComprobante: string, tipo: 'pdf' | 'xml' | 'cdr') {
    try {
      this.logger.log(`Obteniendo archivo ${tipo} para factura: ${numeroComprobante}`);

      if (!numeroComprobante) {
        throw new BadRequestException('Número de comprobante requerido');
      }

      if (!['pdf', 'xml', 'cdr'].includes(tipo)) {
        throw new BadRequestException(`Tipo de archivo inválido: ${tipo}`);
      }

      const factura = await this.prisma.factura.findUnique({
        where: { numeroComprobante },
        include: { comprobanteElectronico: true },
      });

      if (!factura) {
        throw new NotFoundException(`Factura ${numeroComprobante} no encontrada`);
      }

      if (!factura.comprobanteElectronico) {
        throw new NotFoundException(`Archivos no encontrados para la factura ${numeroComprobante}`);
      }

      const contenido = factura.comprobanteElectronico[tipo];
      if (!contenido) {
        throw new NotFoundException(`El archivo de tipo ${tipo} no está disponible para esta factura`);
      }

      const extensiones = {
        pdf: 'pdf',
        xml: 'xml',
        cdr: 'zip'
      };

      return {
        base64: contenido,
        nombreArchivo: `${numeroComprobante}.${extensiones[tipo]}`
      };

    } catch (error) {
      this.logger.error(`Error en obtenerArchivoComprobante: ${error.message}`, error.stack);
      
      if (error instanceof BadRequestException || error instanceof NotFoundException) {
        throw error;
      }
      
      throw new InternalServerErrorException(
        `Error al obtener archivo: ${error.message}`
      );
    }
  }

  private normalizarNumero(numero: string): string {
    if (!numero) return '';
    try {
      const soloNumeros = numero.replace(/\D/g, '');
      return soloNumeros.padStart(8, '0');
    } catch (error) {
      this.logger.warn(`Error normalizando número ${numero}: ${error.message}`);
      return numero || '';
    }
  }

  private sanitizeString(str: string): string {
    if (!str) return '';
    try {
      return str.replace(/\uFFFD/g, '').trim();
    } catch (error) {
      return '';
    }
  }

  private formatearEstadoParaUI(estado: EstadoFactura): string {
    const estadoMap = {
      [EstadoFactura.CONSULTADO]: 'CONSULTADO',
      [EstadoFactura.CON_DETALLE]: 'CON DETALLE',
      [EstadoFactura.REGISTRADO]: 'REGISTRADO',
      [EstadoFactura.CONTABILIZADO]: 'CONTABILIZADO',
    };

    return estadoMap[estado] || String(estado);
  }
}