import { 
  Controller, 
  Post, 
  UseInterceptors, 
  UploadedFile, 
  BadRequestException, 
  Logger, 
  Body, 
  Get, 
  Param, 
  NotFoundException, 
  Put,
  Res,
  InternalServerErrorException,
  HttpCode,
  HttpStatus
} from '@nestjs/common';
import { Response } from 'express';
import { FileInterceptor } from '@nestjs/platform-express';
import { ImageRecognitionService } from './image-recognition.service';
import { FacturaService } from './factura.service';
import { CrearFacturaDto } from './dto/factura.dto';
import { PrismaService } from '../prisma/prisma.service';

@Controller('factura')
export class FacturaController {
  private readonly logger = new Logger(FacturaController.name);

  constructor(
    private readonly imageService: ImageRecognitionService,
    private readonly facturaService: FacturaService,
    private readonly prisma: PrismaService,
  ) {}

  @Post('reconocer')
  @UseInterceptors(FileInterceptor('file'))
  async reconocerYGuardar(@UploadedFile() file: Express.Multer.File) {
    try {
      if (!file) {
        throw new BadRequestException('No se envió archivo para reconocimiento');
      }

      this.logger.log('Archivo recibido para reconocimiento', { 
        filename: file.originalname, 
        size: file.size,
        mimetype: file.mimetype
      });

      // Validar tipo de archivo
      if (!file.mimetype.startsWith('image/')) {
        throw new BadRequestException('El archivo debe ser una imagen');
      }

      // Validar tamaño (máximo 10MB)
      if (file.size > 10 * 1024 * 1024) {
        throw new BadRequestException('El archivo no puede ser mayor a 10MB');
      }
      
      const datos = await this.imageService.analizarImagen(file.buffer);

      try {
        const resultado = await this.facturaService.crearDesdeOCR({
          ruc: datos.ruc,
          numero: datos.numero,
          fecha: datos.fecha,
          monto: datos.monto,
          usuarioId: 1,
        });
        
        if (resultado.created === false) {
          return { 
            mensaje: 'Factura ya registrada', 
            id: resultado.factura.idFactura, 
            datosDetectados: datos,
            yaExiste: true
          };
        }
        
        return { 
          mensaje: 'Factura creada correctamente', 
          id: resultado.factura.idFactura, 
          datosDetectados: datos,
          creada: true
        };
      } catch (serviceError: any) {
        this.logger.error('Error guardando factura desde OCR', serviceError?.stack || serviceError?.message);
        throw new BadRequestException(serviceError?.message || 'Error al crear factura en la base de datos');
      }
    } catch (error) {
      this.logger.error(`Error en reconocerYGuardar: ${error.message}`, error.stack);
      
      if (error instanceof BadRequestException) {
        throw error;
      }
      
      throw new InternalServerErrorException(
        `Error procesando la imagen: ${error.message}`
      );
    }
  }

  @Post('procesarFactura')
  @HttpCode(HttpStatus.OK)
  async procesarFactura(@Body() data: CrearFacturaDto) {
    try {
      this.logger.log('Petición recibida en procesarFactura', { 
        count: data.facturas?.length 
      });

      if (!data.facturas || data.facturas.length === 0) {
        throw new BadRequestException('El array de facturas no puede estar vacío');
      }

      if (data.facturas.length > 100) {
        throw new BadRequestException('No se pueden procesar más de 100 facturas a la vez');
      }
      
      const resultados = await this.facturaService.procesarFacturas(data);
      
      return {
        success: true,
        message: 'Proceso de facturas completado',
        timestamp: new Date().toISOString(),
        ...resultados
      };
    } catch (error) {
      this.logger.error(`Error en procesarFactura: ${error.message}`, error.stack);
      
      if (error instanceof BadRequestException) {
        throw error;
      }
      
      throw new InternalServerErrorException(
        `Error al procesar facturas: ${error.message}`
        
      );
    }
  }

  @Get('ui/:numeroComprobante')
  async obtenerFacturaParaUI(@Param('numeroComprobante') numeroComprobante: string) {
    try {
      this.logger.log(`Obteniendo factura para UI: ${numeroComprobante}`);
      
      if (!numeroComprobante) {
        throw new BadRequestException('Número de comprobante requerido');
      }
      
      const factura = await this.facturaService.obtenerFacturaParaUI(numeroComprobante);
      
      return {
        success: true,
        message: 'Factura obtenida para UI',
        factura,
      };
    } catch (error) {
      this.logger.error(`Error en obtenerFacturaParaUI: ${error.message}`, error.stack);
      
      if (error instanceof BadRequestException) {
        throw error;
      }
      
      if (error.message?.includes('no encontrada')) {
        throw new NotFoundException(`Factura ${numeroComprobante} no encontrada`);
      }
      
      throw new InternalServerErrorException(
        `Error al obtener factura: ${error.message}`
      );
    }
  }

  @Get('ui/usuario/:usuarioId')
  async obtenerFacturasUsuarioParaUI(@Param('usuarioId') usuarioId: string) {
    try {
      this.logger.log(`Obteniendo facturas para UI - Usuario: ${usuarioId}`);
      
      const id = parseInt(usuarioId);
      if (isNaN(id)) {
        throw new BadRequestException('ID de usuario inválido');
      }
      
      const facturas = await this.facturaService.obtenerFacturasParaUI(id);
      
      const distribucion = facturas.reduce((acc, f) => {
        acc[f.estadoFinal] = (acc[f.estadoFinal] || 0) + 1;
        return acc;
      }, {} as Record<string, number>);
      
      return {
        success: true,
        message: 'Facturas obtenidas para UI',
        count: facturas.length,
        distribucionEstados: distribucion,
        facturas,
      };
    } catch (error) {
      this.logger.error(`Error en obtenerFacturasUsuarioParaUI: ${error.message}`, error.stack);
      
      if (error instanceof BadRequestException) {
        throw error;
      }
      
      throw new InternalServerErrorException(
        `Error al obtener facturas: ${error.message}`
      );
    }
  }

  @Get('ui/usuario/:usuarioId/completo')
  async obtenerFacturasUsuarioCompleto(@Param('usuarioId') usuarioId: string) {
    try {
      this.logger.log(`Obteniendo todas las facturas para usuario: ${usuarioId}`);
      
      const id = parseInt(usuarioId);
      if (isNaN(id)) {
        throw new BadRequestException('ID de usuario inválido');
      }
      
      const facturas = await this.facturaService.obtenerFacturasPorUsuario(id);
      
      const facturasUI = facturas.map(factura => {
        const estadoUI = factura.estadoFinal === 'CON_DETALLE' ? 'CON DETALLE' : factura.estadoFinal;
        
        return {
          idFactura: factura.idFactura,
          numeroComprobante: factura.numeroComprobante,
          fechaEmision: factura.fechaEmision,
          estado: estadoUI,
          proveedorRuc: factura.proveedorRuc,
          proveedor: factura.proveedor ? {
            rucProveedor: factura.proveedor.rucProveedor,
            razonSocial: factura.proveedor.razonSocial
          } : null,
          costoTotal: factura.costoTotal?.toString() || '0',
          igv: factura.igv?.toString() || '0',
          importeTotal: factura.importeTotal?.toString() || '0',
          moneda: factura.moneda,
          numero: factura.numero,
          serie: factura.serie,
          detalles: factura.detalles?.map(d => ({
            descripcion: d.descripcion,
            cantidad: d.cantidad?.toString() || '0',
            costoUnitario: d.costoUnitario?.toString() || '0',
            unidadMedida: d.unidadMedida || ''
          })) || []
        };
      });
      
      const distribucion = facturasUI.reduce((acc, f) => {
        acc[f.estado] = (acc[f.estado] || 0) + 1;
        return acc;
      }, {} as Record<string, number>);
      
      return {
        success: true,
        message: 'Todas las facturas obtenidas correctamente',
        count: facturasUI.length,
        distribucionEstados: distribucion,
        facturas: facturasUI
      };
    } catch (error) {
      this.logger.error(`Error en obtenerFacturasUsuarioCompleto: ${error.message}`, error.stack);
      
      if (error instanceof BadRequestException) {
        throw error;
      }
      
      return {
        success: false,
        message: error.message || 'Error al obtener facturas',
        facturas: []
      };
    }
  }

  @Get('ui/usuario/:usuarioId/con-detalle')
  async obtenerFacturasConDetalleParaUI(@Param('usuarioId') usuarioId: string) {
    try {
      this.logger.log(`Obteniendo facturas CON DETALLE para usuario: ${usuarioId}`);
      
      const id = parseInt(usuarioId);
      if (isNaN(id)) {
        throw new BadRequestException('ID de usuario inválido');
      }
      
      const facturas = await this.facturaService.obtenerFacturasParaUI(id);
      
      const facturasConDetalle = facturas.filter(f => 
        f.estadoFinal === 'CON DETALLE' || f.estado === 'CON DETALLE'
      );
      
      return {
        success: true,
        message: 'Facturas con detalle obtenidas para UI',
        count: facturasConDetalle.length,
        estado: 'CON DETALLE',
        facturas: facturasConDetalle,
      };
    } catch (error) {
      this.logger.error(`Error en obtenerFacturasConDetalleParaUI: ${error.message}`, error.stack);
      
      if (error instanceof BadRequestException) {
        throw error;
      }
      
      throw new InternalServerErrorException(
        `Error al obtener facturas: ${error.message}`
      );
    }
  }

  @Put('scraping-completado/:facturaId')
  async scrapingCompletado(
    @Param('facturaId') facturaId: string,
    @Body() body?: { productos?: any[] }
  ) {
    try {
      this.logger.log(`Scraping completado para factura ID: ${facturaId}`);
      
      if (!facturaId) {
        throw new BadRequestException('ID de factura requerido');
      }
      
      const id = parseInt(facturaId);
      if (isNaN(id)) {
        throw new BadRequestException('ID de factura inválido');
      }
      
      // Buscar factura por ID para obtener número de comprobante
      const factura = await this.prisma.factura.findUnique({
        where: { idFactura: id }
      });
      
      if (!factura) {
        throw new NotFoundException(`Factura con ID ${facturaId} no encontrada`);
      }
      
      const resultado = await this.facturaService.scrapingCompletado(
        factura.numeroComprobante, 
        body?.productos
      );
      
      if (!resultado.success) {
        throw new BadRequestException(resultado.error || 'Error marcando scraping como completado');
      }
      
      const estadoFormateado = resultado.factura.estado.replace('_', ' ');
      
      return {
        success: true,
        message: 'Scraping marcado como completado',
        timestamp: new Date().toISOString(),
        factura: {
          ...resultado.factura,
          estado: estadoFormateado,
        },
        estado: estadoFormateado,
        productosGuardados: resultado.productosGuardados || 0,
      };
    } catch (error) {
      this.logger.error(`Error en scrapingCompletado: ${error.message}`, error.stack);
      
      if (error instanceof BadRequestException || error instanceof NotFoundException) {
        throw error;
      }
      
      throw new InternalServerErrorException(
        `Error al procesar scraping completado: ${error.message}`
      );
    }
  }

  @Post('guardar-productos/:numeroComprobante')
  async guardarProductosFactura(
    @Param('numeroComprobante') numeroComprobante: string,
    @Body() body: { productos: any[] }
  ) {
    try {
      this.logger.log(`Guardando productos para factura: ${numeroComprobante}`);
      
      if (!numeroComprobante) {
        throw new BadRequestException('Número de comprobante requerido');
      }
      
      if (!body.productos || !Array.isArray(body.productos)) {
        throw new BadRequestException('Se requiere un array de productos');
      }
      
      if (body.productos.length === 0) {
        throw new BadRequestException('El array de productos no puede estar vacío');
      }
      
      if (body.productos.length > 500) {
        throw new BadRequestException('No se pueden guardar más de 500 productos a la vez');
      }
      
      const resultado = await this.facturaService.guardarProductosFactura(
        numeroComprobante, 
        body.productos
      );
      
      return {
        success: true,
        message: 'Productos guardados exitosamente',
        productosGuardados: resultado.productosGuardados,
        facturaId: resultado.facturaId,
        estadoActualizado: resultado.estadoActualizado,
      };
    } catch (error) {
      this.logger.error(`Error guardando productos: ${error.message}`, error.stack);
      
      if (error instanceof BadRequestException || error instanceof NotFoundException) {
        throw error;
      }
      
      return {
        success: false,
        message: error.message || 'Error guardando productos',
      };
    }
  }

  @Put(':numeroComprobante/detalle')
  async marcarConDetalle(@Param('numeroComprobante') numeroComprobante: string) {
    try {
      this.logger.log(`Marcando con detalle: ${numeroComprobante}`);
      
      if (!numeroComprobante) {
        throw new BadRequestException('Número de comprobante requerido');
      }
      
      const factura = await this.facturaService.marcarConDetalle(numeroComprobante);
      
      const estadoFormateado = factura.estado.replace('_', ' ');
      
      return {
        success: true,
        message: 'Factura marcada con detalle',
        timestamp: new Date().toISOString(),
        factura: {
          ...factura,
          estado: estadoFormateado,
        },
      };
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

  @Put(':numeroComprobante/registrar')
  async registrarFactura(@Param('numeroComprobante') numeroComprobante: string) {
    try {
      this.logger.log(`Registrando factura: ${numeroComprobante}`);
      
      if (!numeroComprobante) {
        throw new BadRequestException('Número de comprobante requerido');
      }
      
      const factura = await this.facturaService.registrarFactura(numeroComprobante);
      
      return {
        success: true,
        message: 'Factura registrada',
        timestamp: new Date().toISOString(),
        factura,
      };
    } catch (error) {
      this.logger.error(`Error registrando factura: ${error.message}`, error.stack);
      
      if (error instanceof BadRequestException || error instanceof NotFoundException) {
        throw error;
      }
      
      throw new InternalServerErrorException(
        `Error registrando factura: ${error.message}`
      );
    }
  }

  @Get('usuario/:usuarioId')
  async obtenerFacturasUsuario(@Param('usuarioId') usuarioId: string) {
    try {
      this.logger.log(`Obteniendo facturas para usuario: ${usuarioId}`);
      
      const id = parseInt(usuarioId);
      if (isNaN(id)) {
        throw new BadRequestException('ID de usuario inválido');
      }
      
      const facturas = await this.facturaService.obtenerFacturasPorUsuario(id);
      
      const distribucion = facturas.reduce((acc, f) => {
        acc[f.estadoFinal] = (acc[f.estadoFinal] || 0) + 1;
        return acc;
      }, {} as Record<string, number>);
      
      return {
        success: true,
        message: 'Facturas obtenidas',
        timestamp: new Date().toISOString(),
        count: facturas.length,
        distribucionEstados: distribucion,
        facturas,
      };
    } catch (error) {
      this.logger.error(`Error obteniendo facturas: ${error.message}`, error.stack);
      
      if (error instanceof BadRequestException) {
        throw error;
      }
      
      throw new InternalServerErrorException(
        `Error al obtener facturas: ${error.message}`
      );
    }
  }

  @Post('registrar-desde-sunat')
  async registrarFacturaDesdeSunat(@Body() body: any) {
    try {
      this.logger.log('Registrando factura desde SUNAT');
      
      if (!body.rucEmisor || !body.serie || !body.numero) {
        throw new BadRequestException('Datos incompletos: se requiere rucEmisor, serie y numero');
      }
      
      const factura = await this.facturaService.registrarDesdeSunat(body);
      
      return {
        success: true,
        idFactura: factura.idFactura,
        numeroComprobante: factura.numeroComprobante,
        message: 'Factura registrada en BD',
      };
    } catch (error) {
      this.logger.error(`Error registrando factura desde SUNAT: ${error.message}`, error.stack);
      
      if (error instanceof BadRequestException) {
        throw error;
      }
      
      return {
        success: false,
        message: error.message || 'Error registrando factura',
      };
    }
  }

  @Get('descargar/:numeroComprobante/:tipo')
  async descargarArchivo(
    @Param('numeroComprobante') numeroComprobante: string,
    @Param('tipo') tipo: 'pdf' | 'xml' | 'cdr',
    @Res() res: Response
  ) {
    try {
      this.logger.log(`Descargando archivo ${tipo} para: ${numeroComprobante}`);
      
      if (!numeroComprobante) {
        throw new BadRequestException('Número de comprobante requerido');
      }
      
      if (!['pdf', 'xml', 'cdr'].includes(tipo)) {
        throw new BadRequestException(`Tipo de archivo inválido: ${tipo}`);
      }
      
      const archivo = await this.facturaService.obtenerArchivoComprobante(numeroComprobante, tipo);
      const buffer = Buffer.from(archivo.base64, 'base64');
      
      const contentTypes = {
        pdf: 'application/pdf',
        xml: 'application/xml',
        cdr: 'application/zip'
      };

      res.setHeader('Content-Type', contentTypes[tipo]);
      res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(archivo.nombreArchivo)}"`);
      res.setHeader('Content-Length', buffer.length);
      
      return res.send(buffer);
    } catch (error) {
      this.logger.error(`Error en descarga: ${error.message}`, error.stack);
      
      if (error instanceof BadRequestException || error instanceof NotFoundException) {
        throw error;
      }
      
      throw new InternalServerErrorException(
        `Error al descargar archivo: ${error.message}`
      );
    }
  }

  @Get('health')
  async healthCheck() {
    try {
      // Verificar conexión a base de datos
      await this.prisma.$queryRaw`SELECT 1`;
      
      return {
        status: 'ok',
        timestamp: new Date().toISOString(),
        database: 'connected'
      };
    } catch (error) {
      this.logger.error(`Health check failed: ${error.message}`);
      return {
        status: 'error',
        timestamp: new Date().toISOString(),
        database: 'disconnected',
        error: error.message
      };
    }
  }
}