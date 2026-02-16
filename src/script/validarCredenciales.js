const { chromium } = require('playwright');

async function validarCredenciales() {
  const ruc = process.argv[2];
  const usuario = process.argv[3];
  const claveSol = process.argv[4];
  
  let browser = null;
  
  try {
    console.log(`🔐 Iniciando validación para RUC: ${ruc}`);
    
    browser = await chromium.launch({ 
      headless: false,  // Puedes cambiar a true en producción
      slowMo: 500
    });
    
    const context = await browser.newContext({ 
      viewport: { width: 1280, height: 800 } 
    });
    const page = await context.newPage();
    
    console.log('🌐 Navegando a SUNAT SOL...');
    await page.goto('https://www.sunat.gob.pe/sol.html', {
      waitUntil: 'networkidle',
      timeout: 60000
    });
    
    console.log('🪟 Abriendo ventana de login...');
    const [popup] = await Promise.all([
      page.waitForEvent('popup', { timeout: 30000 }),
      page.getByRole('link', { name: 'Ingresar' }).nth(1).click(),
    ]);
    
    const loginPage = popup;
    
    console.log('⏳ Esperando que cargue la ventana de login...');
    await loginPage.waitForLoadState('networkidle');
    await loginPage.waitForTimeout(5000);
    
    console.log('📝 Buscando campos de login...');
    
    // --- RUC ---
    console.log('- Buscando campo RUC...');
    const rucField = await loginPage.locator('input[placeholder*="RUC"]').first();
    await rucField.fill(ruc);
    console.log('  ✅ RUC ingresado');
    await loginPage.waitForTimeout(1000);
    
    // --- Usuario ---
    console.log('- Buscando campo Usuario...');
    const userField = await loginPage.locator('input[placeholder*="Usuario"]').first();
    await userField.fill(usuario);
    console.log('  ✅ Usuario ingresado');
    await loginPage.waitForTimeout(1000);
    
    // --- Contraseña ---
    console.log('- Buscando campo Contraseña...');
    const passField = await loginPage.locator('input[type="password"]').first();
    await passField.fill(claveSol);
    console.log('  ✅ Contraseña ingresada');
    await loginPage.waitForTimeout(1000);
    
    // --- Botón ---
    console.log('🚀 Buscando botón de iniciar sesión...');
    const submitButton = await loginPage.locator('button:has-text("Iniciar")').first();
    await submitButton.click();
    console.log('  ✅ Click en iniciar sesión');
    
    console.log('⏳ Esperando respuesta de SUNAT...');
    await loginPage.waitForLoadState('networkidle');
    await loginPage.waitForTimeout(8000);
    
    // --- Verificar resultado ---
    const url = loginPage.url();
    const content = await loginPage.content();
    const title = await loginPage.title();
    
    console.log(`📍 URL: ${url}`);
    console.log(`📄 Title: ${title}`);
    
    let esExitoso = false;
    let mensaje = '';
    
    // CRITERIO 1: Verificar si hay mensaje de error EXPLÍCITO
    if (content.includes('Usuario o clave incorrecta') || 
        content.includes('Credenciales inválidas') ||
        content.includes('Usuario y/o clave')) {
      esExitoso = false;
      mensaje = 'Credenciales incorrectas';
    } 
    // CRITERIO 2: URL del menú principal
    else if (url.includes('e-menu.sunat.gob.pe') || 
             url.includes('MenuInternet') ||
             url.includes('menu') ||
             url.includes('principal')) {
      esExitoso = true;
      mensaje = 'Credenciales válidas';
    }
    // CRITERIO 3: Título de la página
    else if (title.includes('Menú') || 
             title.includes('Bienvenido') ||
             title.includes('SUNAT')) {
      esExitoso = true;
      mensaje = 'Credenciales válidas';
    }
    // CRITERIO 4: Buscar elementos de sesión iniciada
    else {
      const tieneCerrarSesion = await loginPage.getByText('Cerrar sesión').count() > 0 ||
                                await loginPage.getByText('Salir').count() > 0 ||
                                await loginPage.getByText('Cambiar clave').count() > 0;
      
      if (tieneCerrarSesion) {
        esExitoso = true;
        mensaje = 'Credenciales válidas';
      } else {
        const hayFormulario = await loginPage.locator('input[placeholder*="RUC"]').count() > 0;
        
        if (!hayFormulario && !url.includes('sol.html')) {
          esExitoso = true;
          mensaje = 'Credenciales válidas (sesión iniciada)';
        } else {
          esExitoso = false;
          mensaje = 'No se pudo verificar el estado';
        }
      }
    }
    
    console.log(`📊 Resultado FINAL: ${esExitoso ? '✅ VÁLIDO' : '❌ INVÁLIDO'} - ${mensaje}`);
    
    const resultado = {
      success: esExitoso,
      mensaje: mensaje
    };
    
    console.log(JSON.stringify(resultado));
    
    // 🔴 ELIMINADO: Pausa que causaba el timeout
    // console.log('⏸️  Presiona ENTER para cerrar el navegador...');
    // await new Promise(resolve => process.stdin.once('data', resolve));
    
    await browser.close();
    
  } catch (error) {
    console.error('❌ Error en script:', error.message);
    const resultado = {
      success: false,
      mensaje: `Error: ${error.message}`
    };
    console.log(JSON.stringify(resultado));
    
    if (browser) {
      await browser.close().catch(() => {});
    }
  }
}

validarCredenciales();